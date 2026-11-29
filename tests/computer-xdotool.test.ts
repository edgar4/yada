import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computerTool,
  startDockerComputer,
  xdotoolComputer,
} from "../src/index.js";

const signal = AbortSignal.timeout(10_000);
const identity = { actorId: "a", tenantId: "t" };

function fake(geometry = "2560 1600") {
  const calls: string[][] = [];
  const computer = xdotoolComputer({
    exec: (argv) => {
      calls.push([...argv]);
      const output =
        argv[1] === "getdisplaygeometry"
          ? geometry
          : argv[1] === "getmouselocation"
            ? "X=200\nY=100\nSCREEN=0\nWINDOW=1\n"
            : argv[0] === "convert"
              ? "png"
              : "";
      return Promise.resolve(Buffer.from(output));
    },
  });
  const tool = computerTool({
    computer,
    authorize: () => Promise.resolve(true),
    mode: "auto",
  });
  const act = (args: Record<string, unknown>) =>
    tool.execute(args, identity, signal);
  const acts = () =>
    calls.filter(
      (argv) => argv[0] === "xdotool" && argv[1] !== "getdisplaygeometry",
    );
  return { calls, act, acts, computer };
}

describe("xdotool computer", () => {
  it("translates actions into xdotool commands at screen coordinates", async () => {
    const s = fake();
    await s.act({ action: "left_click", coordinate: [10, 20] });
    await s.act({ action: "double_click", text: "shift" });
    await s.act({ action: "right_click", coordinate: [1, 1] });
    await s.act({ action: "middle_click", coordinate: [1, 1] });
    await s.act({ action: "triple_click", coordinate: [1, 1] });
    await s.act({
      action: "left_click_drag",
      start_coordinate: [0, 0],
      coordinate: [5, 5],
    });
    await s.act({ action: "mouse_move", coordinate: [3, 4] });
    await s.act({ action: "left_mouse_down" });
    await s.act({ action: "left_mouse_up" });
    await s.act({
      action: "scroll",
      scroll_direction: "up",
      scroll_amount: 2,
      text: "ctrl",
    });
    await s.act({ action: "type", text: "-a b" });
    await s.act({ action: "key", text: "ctrl+s" });
    await s.act({ action: "hold_key", text: "shift", duration: 1 });
    const move = (x: number, y: number) => [
      "mousemove",
      "--sync",
      String(x),
      String(y),
    ];
    expect(s.acts().map((argv) => argv.slice(1))).toEqual([
      [...move(20, 40), "click", "--repeat", "1", "1"],
      ["keydown", "shift", "click", "--repeat", "2", "1", "keyup", "shift"],
      [...move(2, 2), "click", "--repeat", "1", "3"],
      [...move(2, 2), "click", "--repeat", "1", "2"],
      [...move(2, 2), "click", "--repeat", "3", "1"],
      [...move(0, 0), "mousedown", "1", ...move(10, 10), "mouseup", "1"],
      move(6, 8),
      ["mousedown", "1"],
      ["mouseup", "1"],
      ["keydown", "ctrl", "click", "--repeat", "2", "4", "keyup", "ctrl"],
      ["type", "--delay", "12", "--", "-a b"],
      ["key", "--repeat", "1", "--", "ctrl+s"],
      ["keydown", "shift", "sleep", "1", "keyup", "shift"],
    ]);
  });

  it("maps common key names to xdotool keysyms", async () => {
    const s = fake();
    await s.act({ action: "key", text: "enter" });
    await s.act({ action: "key", text: "cmd+Shift+page_down" });
    await s.act({ action: "hold_key", text: "esc", duration: 1 });
    await s.act({ action: "left_click", coordinate: [1, 1], text: "control" });
    await s.act({ action: "key", text: "f5" });
    await s.act({ action: "key", text: "ctrl+plus" });
    expect(s.acts().map((argv) => argv.slice(1))).toEqual([
      ["key", "--repeat", "1", "--", "Return"],
      ["key", "--repeat", "1", "--", "super+shift+Page_Down"],
      ["keydown", "Escape", "sleep", "1", "keyup", "Escape"],
      [
        "mousemove",
        "--sync",
        "2",
        "2",
        "keydown",
        "ctrl",
        "click",
        "--repeat",
        "1",
        "1",
        "keyup",
        "ctrl",
      ],
      ["key", "--repeat", "1", "--", "F5"],
      ["key", "--repeat", "1", "--", "ctrl+plus"],
    ]);
    expect(
      JSON.stringify(await s.act({ action: "key", text: "hyper+x" })),
    ).toContain('{\\"error\\":\\"refused\\",\\"message\\":\\"Unknown key');
  });

  it("releases held keys and buttons when an action fails", async () => {
    const calls: string[][] = [];
    const computer = xdotoolComputer({
      exec: (argv) => {
        calls.push([...argv]);
        return argv[1] === "keydown" || argv[1] === "mousemove"
          ? Promise.reject(new Error("aborted"))
          : Promise.resolve(Buffer.from(""));
      },
    });
    await expect(
      computer.act({ action: "hold_key", text: "shift", duration: 1 }, signal),
    ).rejects.toThrow("aborted");
    await expect(
      computer.act(
        {
          action: "left_click_drag",
          start_coordinate: [1, 1],
          coordinate: [2, 2],
        },
        signal,
      ),
    ).rejects.toThrow("aborted");
    expect(calls.filter((argv) => /up$/.test(argv[1] ?? ""))).toEqual([
      ["xdotool", "keyup", "shift"],
      ["xdotool", "mouseup", "1"],
    ]);
  });

  it("captures scaled screenshots, zooms and reads the cursor", async () => {
    const s = fake();
    expect(await s.act({ action: "screenshot" })).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        data: Buffer.from("png").toString("base64"),
      },
    ]);
    await s.act({ action: "zoom", region: [0, 0, 640, 400] });
    expect(await s.act({ action: "cursor_position" })).toBe("[100,50]");
    expect(s.calls.filter((argv) => argv[0] === "convert")).toEqual([
      ["convert", "x:root", "-resize", "1280x800!", "png:-"],
      [
        "convert",
        "x:root",
        "-crop",
        "1280x800+0+0",
        "+repage",
        "-resize",
        "1280x800!",
        "png:-",
      ],
    ]);
  });

  it("fails when the display size cannot be read", async () => {
    await expect(fake("").computer.size(signal)).rejects.toThrow(
      "display size",
    );
  });

  it("runs commands with DISPLAY set by default", async () => {
    const computer = xdotoolComputer({ display: ":9" });
    await expect(computer.size(signal)).rejects.toThrow(/failed/);
  });
});

describe("startDockerComputer", () => {
  let dir: string;
  let docker: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "yada-docker-"));
    docker = join(dir, "docker");
    await writeFile(
      docker,
      `#!/bin/sh
echo "$@" >> "${dir}/log"
case "$1" in
  inspect)
    [ -f "${dir}/state" ] && cat "${dir}/state" && exit 0
    [ -f "${dir}/down" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    echo "Error: No such container: run" >&2; exit 1;;
  exec)
    [ -f "${dir}/broken" ] && { echo "broken" >&2; exit 1; }
    [ -f "${dir}/ready" ] || { touch "${dir}/ready"; echo "not yet" >&2; exit 1; }
    echo "1280 800";;
esac
`,
    );
    await chmod(docker, 0o755);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const log = async () =>
    (await readFile(join(dir, "log"), "utf8")).trim().split("\n");

  it("creates the container when it does not exist and waits until it is ready", async () => {
    const computer = await startDockerComputer({
      name: "run-1",
      image: "yada-computer",
      args: ["--memory", "2g"],
      docker,
      signal,
    });
    expect(await computer.size(signal)).toEqual({ width: 1280, height: 800 });
    const lines = await log();
    expect(lines.slice(0, 2)).toEqual([
      "inspect --type container -f {{.State.Running}} run-1",
      "run -d --name run-1 --memory 2g yada-computer",
    ]);
    expect(lines[2]).toBe(
      "exec -e DISPLAY=:1 run-1 xdotool getdisplaygeometry",
    );
  });

  it("removes a container it created that never became ready", async () => {
    await writeFile(join(dir, "broken"), "");
    await expect(
      startDockerComputer({
        name: "run-3",
        image: "i",
        docker,
        signal: AbortSignal.timeout(1500),
      }),
    ).rejects.toThrow();
    expect((await log()).at(-1)).toBe("rm -f run-3");
  });

  it("does not create a container when docker itself fails", async () => {
    await writeFile(join(dir, "down"), "");
    await expect(
      startDockerComputer({ name: "run-4", image: "i", docker, signal }),
    ).rejects.toThrow("Cannot connect");
    expect(await log()).toHaveLength(1);
  });

  it("starts a stopped container and reuses a running one", async () => {
    await writeFile(join(dir, "state"), "false");
    await startDockerComputer({
      name: "run-2",
      image: "i",
      docker,
      signal,
      display: ":2",
    });
    await writeFile(join(dir, "state"), "true");
    await startDockerComputer({ name: "run-2", image: "i", docker, signal });
    const lines = await log();
    expect(lines.filter((line) => /^(run|start) /.test(line))).toEqual([
      "start run-2",
    ]);
    expect(lines).toContain(
      "exec -e DISPLAY=:2 run-2 xdotool getdisplaygeometry",
    );
  });
});
