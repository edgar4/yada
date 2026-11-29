import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ActionRefused } from "../core/tool.js";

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

export const sleep = (seconds: number, signal: AbortSignal) =>
  delay(seconds * 1000, undefined, { signal });

export const clicks = {
  left_click: ["left", 1],
  right_click: ["right", 1],
  middle_click: ["middle", 1],
  double_click: ["left", 2],
  triple_click: ["left", 3],
} as const;

export const scrollDelta = (
  direction: "up" | "down" | "left" | "right",
  step: number,
) =>
  ({
    up: [0, -step],
    down: [0, step],
    left: [-step, 0],
    right: [step, 0],
  })[direction] as [number, number];

export type Key = Readonly<{
  playwright: string;
  xdotool: string;
  mac: number;
  flag: number;
}>;

const named: [string, string, string, number, number?][] = [
  ["shift", "Shift", "shift", 56, 0x20000],
  ["ctrl control", "Control", "ctrl", 59, 0x40000],
  ["alt option", "Alt", "alt", 58, 0x80000],
  ["cmd command meta super win", "Meta", "super", 55, 0x100000],
  ["enter return", "Enter", "Return", 36],
  ["tab", "Tab", "Tab", 48],
  ["space", "Space", "space", 49],
  ["backspace", "Backspace", "BackSpace", 51],
  ["esc escape", "Escape", "Escape", 53],
  ["delete del", "Delete", "Delete", 117],
  ["insert", "Insert", "Insert", 114],
  ["home", "Home", "Home", 115],
  ["end", "End", "End", 119],
  ["pageup page_up", "PageUp", "Page_Up", 116],
  ["pagedown page_down", "PageDown", "Page_Down", 121],
  ["up", "ArrowUp", "Up", 126],
  ["down", "ArrowDown", "Down", 125],
  ["left", "ArrowLeft", "Left", 123],
  ["right", "ArrowRight", "Right", 124],
  ["minus -", "-", "minus", 27],
  ["equal =", "=", "equal", 24],
  ["plus", "+", "plus", 24, 0x20000],
  ["comma ,", ",", "comma", 43],
  ["period .", ".", "period", 47],
  ["slash /", "/", "slash", 44],
  ["semicolon ;", ";", "semicolon", 41],
  ["apostrophe '", "'", "apostrophe", 39],
  ["backslash \\", "\\", "backslash", 42],
  ["grave `", "`", "grave", 50],
  ["bracketleft [", "[", "bracketleft", 33],
  ["bracketright ]", "]", "bracketright", 30],
  ...[122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111].map(
    (code, index): [string, string, string, number] => {
      const name = `F${String(index + 1)}`;
      return [name.toLowerCase(), name, name, code];
    },
  ),
];
const table = new Map<string, Key>(
  named.flatMap(([aliases, playwright, xdotool, mac, flag = 0]) =>
    aliases
      .split(" ")
      .map((alias) => [alias, { playwright, xdotool, mac, flag }]),
  ),
);
const layout = "asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0\0`";

export function parseKeys(combo: string): Key[] {
  return combo.split("+").map((part) => {
    const name = part.trim().toLowerCase();
    const key =
      table.get(name) ??
      (/^[a-z\d]$/.test(name)
        ? {
            playwright: name,
            xdotool: name,
            mac: layout.indexOf(name),
            flag: 0,
          }
        : undefined);
    if (!key) throw new ActionRefused(`Unknown key "${part}" in "${combo}"`);
    return key;
  });
}
