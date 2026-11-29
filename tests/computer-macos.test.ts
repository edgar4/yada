import { writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { computerTool, macosComputer, type AppTier } from "../src/index.js";

const signal = AbortSignal.timeout(10_000);
const identity = { actorId: "a", tenantId: "t" };

function fake(
  apps: Record<string, AppTier>,
  options: { hideOthers?: boolean; onEscape?: () => void } = {},
) {
  const commands: { op: string; [key: string]: unknown }[] = [];
  const argv: string[][] = [];
  let escapes = 1;
  const state = { front: "Notes", at: "Notes" };
  const computer = macosComputer({
    apps,
    ...options,
    exec: async (args, abort) => {
      argv.push([...args]);
      if (args[0] === "screencapture")
        await writeFile(args.at(-1) ?? "", "png");
      if (args[0] !== "osascript") return Buffer.from("");
      const command = JSON.parse(args[5] ?? "{}") as (typeof commands)[number];
      commands.push(command);
      if (command.op === "escape" && escapes-- <= 0)
        await new Promise((_, reject) => {
          abort.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      const replies: Record<string, string> = {
        size: "[1440,900]",
        cursor: "[700,400]",
        front: state.front,
        at: state.at,
      };
      return Buffer.from(replies[command.op] ?? "");
    },
  });
  const tool = computerTool({
    computer,
    authorize: () => Promise.resolve(true),
    mode: "auto",
    maxLongEdge: 1440,
  });
  const act = (args: Record<string, unknown>) =>
    tool.execute(args, identity, signal);
  const events = () =>
    commands.filter((command) => command.op === "events").map((c) => c.events);
  return { act, commands, argv, events, state, computer };
}

it("posts mouse, scroll and key events at screen points", async () => {
  const s = fake({ Notes: "full" });
  await s.act({ action: "double_click", coordinate: [10, 20], text: "shift" });
  await s.act({ action: "right_click" });
  await s.act({
    action: "scroll",
    coordinate: [1, 1],
    scroll_direction: "down",
    scroll_amount: 2,
  });
  await s.act({
    action: "left_click_drag",
    start_coordinate: [1, 2],
    coordinate: [3, 4],
  });
  await s.act({ action: "left_mouse_down" });
  await s.act({ action: "mouse_move", coordinate: [6, 6] });
  await s.act({ action: "left_mouse_up" });
  await s.act({ action: "mouse_move", coordinate: [7, 7] });
  await s.act({ action: "key", text: "cmd+S", repeat: 2 });
  await s.act({ action: "hold_key", text: "shift", duration: 1 });
  await s.act({ action: "type", text: "hi" });
  expect(s.events()).toEqual([
    [
      ["mouse", 5, 10, 20, 0, 0, 0],
      ["mouse", 1, 10, 20, 0, 1, 0x20000],
      ["mouse", 2, 10, 20, 0, 1, 0x20000],
      ["mouse", 1, 10, 20, 0, 2, 0x20000],
      ["mouse", 2, 10, 20, 0, 2, 0x20000],
    ],
    [
      ["mouse", 5, 700, 400, 0, 0, 0],
      ["mouse", 3, 700, 400, 1, 1, 0],
      ["mouse", 4, 700, 400, 1, 1, 0],
    ],
    [
      ["mouse", 5, 1, 1, 0, 0, 0],
      ["scroll", -6, 0, 0],
    ],
    [
      ["mouse", 5, 1, 2, 0, 0, 0],
      ["mouse", 1, 1, 2, 0, 1, 0],
      ["sleep", 0.05],
      ["mouse", 6, 3, 4, 0, 1, 0],
      ["sleep", 0.05],
      ["mouse", 2, 3, 4, 0, 1, 0],
    ],
    [["mouse", 1, 700, 400, 0, 1, 0]],
    [["mouse", 6, 6, 6, 0, 0, 0]],
    [["mouse", 2, 700, 400, 0, 1, 0]],
    [["mouse", 5, 7, 7, 0, 0, 0]],
    [
      ["key", 55, true, 0x100000],
      ["key", 1, true, 0x100000],
      ["key", 1, false, 0],
      ["key", 55, false, 0],
      ["key", 55, true, 0x100000],
      ["key", 1, true, 0x100000],
      ["key", 1, false, 0],
      ["key", 55, false, 0],
    ],
    [
      ["key", 56, true, 0x20000],
      ["sleep", 1],
      ["key", 56, false, 0],
    ],
  ]);
  expect(s.commands).toContainEqual({ op: "type", text: "hi" });
  expect(s.commands).toContainEqual({ op: "at", x: 3, y: 4 });
});

it("refuses actions on apps without the needed tier", async () => {
  const s = fake({ Notes: "click", Safari: "view" });
  expect(await s.act({ action: "left_click", coordinate: [1, 1] })).toBe("OK");
  expect(await s.act({ action: "type", text: "x" })).toContain(
    "Notes is not allowed for typing",
  );
  s.state.at = "Safari";
  expect(await s.act({ action: "left_click", coordinate: [1, 1] })).toContain(
    '"error":"refused"',
  );
  s.state.at = "";
  expect(
    await s.act({
      action: "left_click_drag",
      start_coordinate: [1, 1],
      coordinate: [2, 2],
    }),
  ).toContain("That part of the screen is not allowed");
  s.state.front = "Safari";
  expect(await s.act({ action: "key", text: "Return" })).toContain("Safari");
  expect(s.events()).toHaveLength(1);
});

it("rejects unknown keys", async () => {
  const s = fake({ Notes: "full" });
  expect(await s.act({ action: "key", text: "ctrl+nope" })).toContain(
    'Unknown key \\"nope\\"',
  );
});

it("captures scaled screenshots and zooms, hides other apps once and watches Escape", async () => {
  const onEscape = vi.fn();
  const s = fake({ Notes: "full" }, { hideOthers: true, onEscape });
  const [image] = (await s.act({ action: "screenshot" })) as unknown as [
    { data: string },
  ];
  expect(Buffer.from(image.data, "base64").toString()).toBe("png");
  await s.act({ action: "zoom", region: [10, 20, 110, 70] });
  expect(await s.act({ action: "cursor_position" })).toBe("[700,400]");
  await s.act({ action: "left_click", coordinate: [1, 1] });
  await s.act({ action: "left_click", coordinate: [1, 1] });
  await vi.waitFor(() => {
    expect(onEscape).toHaveBeenCalledOnce();
  });
  s.computer.close();
  expect(s.commands.filter((command) => command.op === "hide")).toEqual([
    { op: "hide", keep: ["Notes"] },
  ]);
  const shots = s.argv.filter((args) => args[0] !== "osascript");
  expect(shots.map((args) => args.slice(0, -1))).toEqual([
    ["screencapture", "-x", "-t", "png", "-m"],
    ["sips", "-z", "900", "1440", shots[1]?.[4] ?? "", "--out"],
    ["screencapture", "-x", "-t", "png", "-R", "10,20,100,50"],
    ["sips", "-z", "50", "100", shots[3]?.[4] ?? "", "--out"],
  ]);
});
