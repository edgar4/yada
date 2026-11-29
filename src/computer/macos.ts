import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputerRefused,
  type Computer,
  type Point,
  type ScreenAction,
} from "../core/computer.js";
import { run, type Exec } from "./xdotool.js";

export type AppTier = "view" | "click" | "full";
type Event =
  | ["mouse", number, number, number, number, number, number]
  | ["key", number, boolean, number]
  | ["scroll", number, number, number]
  | ["sleep", number];

const script = `ObjC.import("Cocoa");
function run(argv) {
  const c = JSON.parse(argv[0]);
  const screen = $.NSScreen.mainScreen.frame.size;
  if (c.op === "size") return JSON.stringify([screen.width, screen.height]);
  if (c.op === "cursor") {
    const m = $.NSEvent.mouseLocation;
    return JSON.stringify([Math.round(m.x), Math.round(screen.height - m.y)]);
  }
  if (c.op === "front")
    return $.NSWorkspace.sharedWorkspace.frontmostApplication.localizedName.js;
  if (c.op === "at") {
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)));
    const hit = windows.find((w) => {
      const b = w.kCGWindowBounds;
      return w.kCGWindowAlpha > 0 && c.x >= b.X && c.y >= b.Y && c.x < b.X + b.Width && c.y < b.Y + b.Height;
    });
    return hit ? hit.kCGWindowOwnerName : "";
  }
  if (c.op === "hide") {
    for (const app of $.NSWorkspace.sharedWorkspace.runningApplications.js)
      if (app.activationPolicy === 0 && !c.keep.includes(app.localizedName.js)) app.hide;
    return "";
  }
  if (c.op === "type") {
    Application("System Events").keystroke(c.text);
    return "";
  }
  if (c.op === "escape") {
    while (!$.CGEventSourceKeyState(1, 53)) delay(0.03);
    while ($.CGEventSourceKeyState(1, 53)) delay(0.03);
    return "escape";
  }
  for (const e of c.events) {
    let event;
    if (e[0] === "sleep") { delay(e[1]); continue; }
    if (e[0] === "mouse") {
      event = $.CGEventCreateMouseEvent($(), e[1], $.CGPointMake(e[2], e[3]), e[4]);
      $.CGEventSetIntegerValueField(event, 1, e[5]);
      $.CGEventSetFlags(event, e[6]);
    } else if (e[0] === "key") {
      event = $.CGEventCreateKeyboardEvent($(), e[1], e[2]);
      $.CGEventSetFlags(event, e[3]);
    } else {
      event = $.CGEventCreateScrollWheelEvent2($(), 1, 2, e[1], e[2], 0);
      $.CGEventSetFlags(event, e[3]);
    }
    $.CGEventPost(1, event);
    delay(0.01);
  }
  return "";
}`;

const modifiers: Record<string, [number, number]> = {
  shift: [56, 0x20000],
  ctrl: [59, 0x40000],
  control: [59, 0x40000],
  alt: [58, 0x80000],
  option: [58, 0x80000],
  super: [55, 0x100000],
  cmd: [55, 0x100000],
  command: [55, 0x100000],
  meta: [55, 0x100000],
};
const layout = "asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0\0`";
const codes: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  escape: 53,
  delete: 117,
  home: 115,
  end: 119,
  page_up: 116,
  page_down: 121,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  minus: 27,
  equal: 24,
  comma: 43,
  period: 47,
  slash: 44,
  semicolon: 41,
  apostrophe: 39,
  backslash: 42,
  grave: 50,
  bracketleft: 33,
  bracketright: 30,
  ...Object.fromEntries(
    [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].map(
      (code, index) => [`f${String(index + 1)}`, code],
    ),
  ),
};

function combo(text: string) {
  const keys = text.split("+").map((key) => key.trim().toLowerCase());
  const flags = keys.reduce((all, key) => all | (modifiers[key]?.[1] ?? 0), 0);
  const parsed = keys.map((key) => {
    const code =
      modifiers[key]?.[0] ??
      codes[key] ??
      (key.length === 1 && layout.includes(key)
        ? layout.indexOf(key)
        : undefined);
    if (code === undefined)
      throw new ComputerRefused(`Unknown key "${key}" in "${text}"`);
    return code;
  });
  return { codes: parsed, flags };
}
const press = (text: string, down: boolean): Event[] => {
  const { codes: keys, flags } = combo(text);
  return (down ? keys : [...keys].reverse()).map((code) => [
    "key",
    code,
    down,
    down ? flags : 0,
  ]);
};
const holdFlags = (text: string | undefined) => (text ? combo(text).flags : 0);
const buttons = {
  left_click: [0, 1, 2, 1],
  right_click: [1, 3, 4, 1],
  middle_click: [2, 25, 26, 1],
  double_click: [0, 1, 2, 2],
  triple_click: [0, 1, 2, 3],
} as const;

export function macosComputer(options: {
  apps: Readonly<Record<string, AppTier>>;
  hideOthers?: boolean;
  onEscape?: () => void;
  exec?: Exec;
}): Computer & { close: () => void } {
  const exec: Exec =
    options.exec ??
    ((argv, signal) => run(argv[0] ?? "", argv.slice(1), signal));
  const jxa = async (command: object, signal: AbortSignal) =>
    (
      await exec(
        [
          "osascript",
          "-l",
          "JavaScript",
          "-e",
          script,
          JSON.stringify(command),
        ],
        signal,
      )
    )
      .toString()
      .trim();
  const watching = new AbortController();
  let started = false;
  let held = false;
  const start = async (signal: AbortSignal) => {
    if (started) return;
    started = true;
    if (options.hideOthers)
      await jxa({ op: "hide", keep: Object.keys(options.apps) }, signal);
    if (options.onEscape)
      void (async () => {
        for (;;) {
          try {
            await jxa({ op: "escape" }, watching.signal);
          } catch {
            return;
          }
          options.onEscape?.();
        }
      })();
  };
  const allow = (app: string, needs: AppTier, what: string) => {
    const tier = options.apps[app];
    if (tier === "full" || (needs === "click" && tier === "click")) return;
    throw new ComputerRefused(
      `${app || "That part of the screen"} is not allowed for ${what}. Ask the user to allow it.`,
    );
  };
  const cursor = async (signal: AbortSignal) =>
    JSON.parse(await jxa({ op: "cursor" }, signal)) as [number, number];
  const capture = async (
    region: readonly [number, number, number, number] | undefined,
    { width, height }: { width: number; height: number },
    signal: AbortSignal,
  ) => {
    const dir = await mkdtemp(join(tmpdir(), "yada-screen-"));
    const file = join(dir, "screen.png");
    try {
      await exec(
        [
          "screencapture",
          "-x",
          "-t",
          "png",
          ...(region
            ? [
                "-R",
                [
                  region[0],
                  region[1],
                  region[2] - region[0],
                  region[3] - region[1],
                ].join(","),
              ]
            : ["-m"]),
          file,
        ],
        signal,
      );
      await exec(
        ["sips", "-z", String(height), String(width), file, "--out", file],
        signal,
      );
      return {
        type: "image" as const,
        mimeType: "image/png" as const,
        data: (await readFile(file)).toString("base64"),
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const mouse = async (
    action: ScreenAction & { coordinate?: Point | undefined },
    signal: AbortSignal,
  ): Promise<Event[]> => {
    const [x, y] = action.coordinate ?? (await cursor(signal));
    allow(await jxa({ op: "at", x, y }, signal), "click", "mouse actions");
    const move = (type: number): Event => ["mouse", type, x, y, 0, 0, 0];
    switch (action.action) {
      case "left_click":
      case "right_click":
      case "middle_click":
      case "double_click":
      case "triple_click": {
        const [button, down, up, count] = buttons[action.action];
        const flags = holdFlags(action.text);
        return [
          move(5),
          ...Array.from({ length: count }, (_, index): Event[] => [
            ["mouse", down, x, y, button, index + 1, flags],
            ["mouse", up, x, y, button, index + 1, flags],
          ]).flat(),
        ];
      }
      case "mouse_move":
        return [move(held ? 6 : 5)];
      case "left_mouse_down":
        held = true;
        return [["mouse", 1, x, y, 0, 1, 0]];
      case "left_mouse_up":
        held = false;
        return [["mouse", 2, x, y, 0, 1, 0]];
      case "scroll": {
        const amount = action.scroll_amount * 3;
        const [dy, dx] = (
          {
            up: [amount, 0],
            down: [-amount, 0],
            left: [0, amount],
            right: [0, -amount],
          } as const
        )[action.scroll_direction];
        return [move(5), ["scroll", dy, dx, holdFlags(action.text)]];
      }
      default:
        return [];
    }
  };
  return {
    close: () => {
      watching.abort();
    },
    size: async (signal) => {
      const [width, height] = JSON.parse(await jxa({ op: "size" }, signal)) as [
        number,
        number,
      ];
      return { width, height };
    },
    screenshot: (size, signal) => capture(undefined, size, signal),
    zoom: (region, size, signal) => capture(region, size, signal),
    cursorPosition: cursor,
    act: async (action, signal) => {
      await start(signal);
      let events: Event[];
      switch (action.action) {
        case "type":
        case "key":
        case "hold_key":
          allow(await jxa({ op: "front" }, signal), "full", "typing");
          if (action.action === "type") {
            await jxa({ op: "type", text: action.text }, signal);
            return;
          }
          events =
            action.action === "key"
              ? Array.from({ length: action.repeat ?? 1 }, () => [
                  ...press(action.text, true),
                  ...press(action.text, false),
                ]).flat()
              : [
                  ...press(action.text, true),
                  ["sleep", action.duration],
                  ...press(action.text, false),
                ];
          break;
        case "left_click_drag": {
          const [x0, y0] = action.start_coordinate;
          const [x1, y1] = action.coordinate;
          allow(
            await jxa({ op: "at", x: x0, y: y0 }, signal),
            "click",
            "mouse actions",
          );
          allow(
            await jxa({ op: "at", x: x1, y: y1 }, signal),
            "click",
            "mouse actions",
          );
          events = [
            ["mouse", 5, x0, y0, 0, 0, 0],
            ["mouse", 1, x0, y0, 0, 1, 0],
            ["sleep", 0.05],
            ["mouse", 6, x1, y1, 0, 1, 0],
            ["sleep", 0.05],
            ["mouse", 2, x1, y1, 0, 1, 0],
          ];
          break;
        }
        default:
          events = await mouse(action, signal);
      }
      await jxa({ op: "events", events }, signal);
    },
  };
}
