import { execFile } from "node:child_process";
import type { Computer, ScreenAction } from "../core/computer.js";

export type Exec = (
  argv: readonly string[],
  signal: AbortSignal,
) => Promise<Buffer>;

export const run = (
  command: string,
  args: readonly string[],
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
) =>
  new Promise<Buffer>((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "buffer", signal, maxBuffer: 64_000_000, env },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              `${command} failed: ${stderr.toString().trim() || error.message}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });

const buttons = {
  left_click: [1, 1],
  right_click: [3, 1],
  middle_click: [2, 1],
  double_click: [1, 2],
  triple_click: [1, 3],
} as const;
const wheel = { up: 4, down: 5, left: 6, right: 7 } as const;
const names: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  tab: "Tab",
  space: "space",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  cmd: "super",
  command: "super",
  meta: "super",
  win: "super",
  option: "alt",
  control: "ctrl",
};
const keys = (combo: string) =>
  combo
    .split("+")
    .map((key) =>
      /^f\d{1,2}$/i.test(key.trim())
        ? key.trim().toUpperCase()
        : (names[key.trim().toLowerCase()] ?? key.trim()),
    )
    .join("+");

function xdotool(action: ScreenAction): string[] {
  const move = (point: readonly [number, number] | undefined) =>
    point ? ["mousemove", "--sync", String(point[0]), String(point[1])] : [];
  const hold = (held: string | undefined, inner: string[]) =>
    held ? ["keydown", keys(held), ...inner, "keyup", keys(held)] : inner;
  const click = (button: number, repeat: number) => [
    "click",
    "--repeat",
    String(repeat),
    String(button),
  ];
  switch (action.action) {
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click": {
      const [button, repeat] = buttons[action.action];
      return [
        ...move(action.coordinate),
        ...hold(action.text, click(button, repeat)),
      ];
    }
    case "left_click_drag":
      return [
        ...move(action.start_coordinate),
        "mousedown",
        "1",
        ...move(action.coordinate),
        "mouseup",
        "1",
      ];
    case "mouse_move":
      return move(action.coordinate);
    case "left_mouse_down":
      return ["mousedown", "1"];
    case "left_mouse_up":
      return ["mouseup", "1"];
    case "scroll":
      return [
        ...move(action.coordinate),
        ...hold(
          action.text,
          click(wheel[action.scroll_direction], action.scroll_amount),
        ),
      ];
    case "type":
      return ["type", "--delay", "12", "--", action.text];
    case "key":
      return [
        "key",
        "--repeat",
        String(action.repeat ?? 1),
        "--",
        keys(action.text),
      ];
    case "hold_key":
      return [
        "keydown",
        keys(action.text),
        "sleep",
        String(action.duration),
        "keyup",
        keys(action.text),
      ];
  }
}

export function xdotoolComputer(
  options: { display?: string; exec?: Exec } = {},
): Computer {
  const display = options.display ?? ":1";
  const exec =
    options.exec ??
    ((argv, signal) =>
      run(argv[0] ?? "", argv.slice(1), signal, {
        ...process.env,
        DISPLAY: display,
      }));
  const capture = async (args: string[], signal: AbortSignal) => ({
    type: "image" as const,
    mimeType: "image/png" as const,
    data: (
      await exec(["convert", "x:root", ...args, "png:-"], signal)
    ).toString("base64"),
  });
  return {
    size: async (signal) => {
      const [width, height] = (
        await exec(["xdotool", "getdisplaygeometry"], signal)
      )
        .toString()
        .trim()
        .split(/\s+/)
        .map(Number);
      if (!width || !height) throw new Error("Unable to read the display size");
      return { width, height };
    },
    screenshot: ({ width, height }, signal) =>
      capture(["-resize", `${String(width)}x${String(height)}!`], signal),
    zoom: ([x0, y0, x1, y1], { width, height }, signal) =>
      capture(
        [
          "-crop",
          `${String(x1 - x0)}x${String(y1 - y0)}+${String(x0)}+${String(y0)}`,
          "+repage",
          "-resize",
          `${String(width)}x${String(height)}!`,
        ],
        signal,
      ),
    cursorPosition: async (signal) => {
      const output = (
        await exec(["xdotool", "getmouselocation", "--shell"], signal)
      ).toString();
      const value = (name: string) =>
        Number(new RegExp(`^${name}=(\\d+)`, "m").exec(output)?.[1] ?? 0);
      return [value("X"), value("Y")];
    },
    act: async (action, signal) => {
      const args = xdotool(action);
      if (args.length) await exec(["xdotool", ...args], signal);
    },
  };
}

export function dockerComputer(options: {
  container: string;
  display?: string;
  docker?: string;
}): Computer {
  const display = options.display ?? ":1";
  return xdotoolComputer({
    display,
    exec: (argv, signal) =>
      run(
        options.docker ?? "docker",
        ["exec", "-e", `DISPLAY=${display}`, options.container, ...argv],
        signal,
      ),
  });
}

export async function startDockerComputer(options: {
  name: string;
  image: string;
  signal: AbortSignal;
  args?: readonly string[];
  display?: string;
  docker?: string;
}): Promise<Computer> {
  const { name, signal } = options;
  const docker = options.docker ?? "docker";
  const running = await run(
    docker,
    ["inspect", "-f", "{{.State.Running}}", name],
    signal,
  ).then(
    (output) => output.toString().trim(),
    () => undefined,
  );
  if (running === undefined)
    await run(
      docker,
      ["run", "-d", "--name", name, ...(options.args ?? []), options.image],
      signal,
    );
  else if (running !== "true") await run(docker, ["start", name], signal);
  const computer = dockerComputer({
    container: name,
    docker,
    ...(options.display ? { display: options.display } : {}),
  });
  for (let attempt = 1; ; attempt++)
    try {
      await computer.size(signal);
      return computer;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
}
