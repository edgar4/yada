import { Console } from "node:console";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createCodingAgent, createFakeProvider } from "../src/index.js";
import { commands, type Commands } from "../src/cli/coding.js";
import { runTui } from "../src/cli/tui.js";
import type { AgentEvent } from "../src/core/hooks.js";
import { call, gate, say } from "./helpers/fixtures.js";

const pause = 600;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function start(
  provider: ReturnType<typeof createFakeProvider>,
  mode?: "plan",
) {
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 100,
    rows: 40,
  });
  let screen = "";
  stdout.on("data", (chunk) => {
    screen += String(chunk);
  });
  vi.stubGlobal("console", Object.assign(Object.create(console), { Console }));
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as never);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as never);
  const ref: { handlers?: Commands; asked: boolean } = { asked: false };
  let listener: ((event: AgentEvent) => void) | undefined;
  const agent = await createCodingAgent({
    root: await mkdtemp(join(tmpdir(), "yada-tui-")),
    home: await mkdtemp(join(tmpdir(), "yada-home-")),
    provider,
    ...(mode && { mode }),
    approve: (request) => {
      ref.asked = true;
      return ref.handlers?.approve(request) ?? Promise.resolve("no");
    },
    onEvent: (event) => listener?.(event),
  });
  const handlers = (ref.handlers = commands(agent, {} as never));
  const done = runTui(agent, handlers, "go", (next) => {
    listener = next;
  });
  const type = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(50);
    }
  };
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(1);
  });
  await sleep(50);
  return {
    ref,
    type,
    get screen() {
      return screen;
    },
    exit: async () => {
      await type("/exit", "\r");
      await done;
    },
  };
}

it("shows the running cost when prices are configured", async () => {
  vi.stubEnv("YADA_LLM_PRICE_INPUT_PER_1K", "1000000");
  vi.stubEnv("YADA_LLM_PRICE_OUTPUT_PER_1K", "0");
  const tui = await start(
    createFakeProvider(() => ({
      ...say("done"),
      usage: { inputTokens: 1500, outputTokens: 0 },
    })),
  );
  await vi.waitFor(() => {
    expect(tui.screen).toContain("cost 1.5000");
  });
  await tui.exit();
});

it("steers a running turn before it changes anything", async () => {
  const first = gate();
  const provider = createFakeProvider(async (_request, n) => {
    if (n > 1) return say("done");
    await first.waiting;
    return call("bash", { command: "rm -rf x" });
  });
  const tui = await start(provider);
  await tui.type("also b", "\r");
  first.release();
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  expect(tui.ref.asked).toBe(false);
  expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
    { role: "tool", content: expect.stringContaining("Not run") as string },
    { role: "user", content: "also b" },
  ]);
  await tui.exit();
});

it("keeps a message typed as an approval opens and declines with instructions", async () => {
  const first = gate();
  const provider = createFakeProvider(async (_request, n) => {
    if (n > 1) return say("done");
    await first.waiting;
    return call("bash", { command: "rm -rf x" });
  });
  const tui = await start(provider);
  await tui.type("my draft");
  first.release();
  await vi.waitFor(() => {
    expect(tui.ref.asked).toBe(true);
  });
  await tui.type(" ", "t", "o", "o");
  await sleep(pause);
  await tui.type("y", "\u007f", "\r");
  expect(tui.screen).not.toContain("Allowed");
  await sleep(pause);
  await tui.type("t", "only x/tmp", "\r");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  expect(provider.requests[1]?.messages.slice(-3)).toMatchObject([
    {
      role: "tool",
      content: expect.stringContaining("instructions follow") as string,
    },
    { role: "user", content: "my draft too" },
    { role: "user", content: "only x/tmp" },
  ]);
  await tui.exit();
});

it("treats keys as text once the user types into an approval", async () => {
  const provider = createFakeProvider((_request, n) =>
    n === 1 ? call("bash", { command: "rm -rf x" }) : say("done"),
  );
  const tui = await start(provider);
  await vi.waitFor(() => {
    expect(tui.ref.asked).toBe(true);
  });
  await sleep(pause);
  await tui.type("/x", "\r");
  await vi.waitFor(() => {
    expect(tui.screen).toContain("Commands run after the agent stops");
  });
  await tui.type("\u007f", "\u007f");
  await sleep(pause);
  await tui.type("x");
  await sleep(pause);
  await tui.type("a", "\r");
  await sleep(pause);
  await tui.type("n");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
    {
      role: "tool",
      content: expect.stringContaining("instructions follow") as string,
    },
    { role: "user", content: "xa" },
  ]);
  await tui.exit();
});

it("saves an approval so it is not asked again", async () => {
  const provider = createFakeProvider((_request, n) =>
    n === 1 ? call("bash", { command: "echo x" }) : say("done"),
  );
  const tui = await start(provider);
  await vi.waitFor(() => {
    expect(tui.ref.asked).toBe(true);
  });
  await sleep(pause);
  await tui.type("d");
  await vi.waitFor(() => {
    expect(tui.screen).toContain("Allowed bash(echo x) from now on");
  });
  await tui.exit();
});

it("puts unread direction back in the prompt when the turn stops", async () => {
  const first = gate();
  const provider = createFakeProvider(async (_request, n) => {
    if (n > 1) return say("done");
    await first.waiting;
    throw new Error("down");
  });
  const tui = await start(provider);
  await tui.type("later", "\r", "first");
  first.release();
  await vi.waitFor(() => {
    expect(tui.screen).toContain("The run failed");
  });
  await tui.type("\r");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  expect(provider.requests[1]?.messages).toEqual([
    { role: "user", content: "go" },
    { role: "user", content: "first later" },
  ]);
  await tui.exit();
});

it("revises a plan with typed feedback, then runs it", async () => {
  const provider = createFakeProvider((_request, n) => say(`${String(n)}.`));
  const tui = await start(provider, "plan");
  await tui.type("3 tests too", "\r");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  expect(provider.requests[1]?.system).toContain("Plan mode is on");
  expect(provider.requests[1]?.messages.at(-1)).toEqual({
    role: "user",
    content: "3 tests too",
  });
  await tui.type("\r", "1", "\r");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(3);
  });
  expect(provider.requests[2]?.system).not.toContain("Plan mode is on");
  await tui.exit();
});
