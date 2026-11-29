import type { Computer, ScreenAction } from "../core/computer.js";
import { clicks, parseKeys, run, sleep, type Exec } from "./shared.js";

const buttons = { left: 1, middle: 2, right: 3 } as const;
const wheel = { up: 4, down: 5, left: 6, right: 7 } as const;
const keys = (combo: string) =>
  parseKeys(combo)
    .map((key) => key.xdotool)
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
      const [button, repeat] = clicks[action.action];
      return [
        ...move(action.coordinate),
        ...hold(action.text, click(buttons[button], repeat)),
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
      if (!args.length) return;
      try {
        await exec(["xdotool", ...args], signal);
      } catch (error) {
        const release = [
          ...(action.action === "left_click_drag" ? ["mouseup", "1"] : []),
          ...("text" in action && action.text && action.action !== "type"
            ? ["keyup", keys(action.text)]
            : []),
        ];
        if (release.length)
          await exec(["xdotool", ...release], AbortSignal.timeout(2000)).catch(
            () => undefined,
          );
        throw error;
      }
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
    ["inspect", "--type", "container", "-f", "{{.State.Running}}", name],
    signal,
  ).then(
    (output) => output.toString().trim(),
    (error: unknown) => {
      if (error instanceof Error && /no such/i.test(error.message))
        return undefined;
      throw error;
    },
  );
  const computer = dockerComputer({
    container: name,
    docker,
    ...(options.display ? { display: options.display } : {}),
  });
  try {
    if (running === undefined)
      await run(
        docker,
        ["run", "-d", "--name", name, ...(options.args ?? []), options.image],
        signal,
      );
    else if (running !== "true") await run(docker, ["start", name], signal);
    for (let attempt = 1; ; attempt++)
      try {
        await computer.size(signal);
        return computer;
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 50) throw error;
        await sleep(0.2, signal);
      }
  } catch (error) {
    if (running === undefined)
      await run(docker, ["rm", "-f", name], AbortSignal.timeout(10_000)).catch(
        () => undefined,
      );
    throw error;
  }
}
