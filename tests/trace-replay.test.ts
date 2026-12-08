import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  agentTool,
  createFakeProvider,
  readTool,
  run,
  ToolCallError,
  writeTool,
  type ProviderResult,
} from "../src/index.js";
import {
  readTrace,
  recordingHooks,
  replayTrace,
  type TraceEntry,
} from "../src/entries/trace.js";
import { traceCommand } from "../src/cli/trace.js";
import { call, identity, say } from "./helpers/fixtures.js";

const live = vi.hoisted(() => ({ script: [] as ProviderResult[] }));
vi.mock("../src/providers/config.js", async () => {
  const { createFakeProvider } = await import("../src/providers/fake.js");
  return {
    providerConfigFromEnv: () => ({}),
    createProvider: () =>
      createFakeProvider(
        (_request, n) =>
          live.script[n - 1] ?? {
            content: "forked",
            toolCalls: [],
            finishReason: "stop",
          },
      ),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const lookup = readTool({
  name: "lookup",
  description: "Look up a record",
  input: z.strictObject({ id: z.string() }),
  authorize: () => Promise.resolve(true),
  execute: ({ id }) =>
    id === "bad"
      ? Promise.reject(
          new ToolCallError("no record", "request_failed", "received"),
        )
      : Promise.resolve(`record ${id}`),
});
const helper = (hooks: ReturnType<typeof recordingHooks>) =>
  agentTool({
    name: "helper",
    description: "Helps",
    provider: createFakeProvider((request) =>
      request.messages.length === 1
        ? call("lookup", { id: "x" }, "k1")
        : say("child done"),
    ),
    tools: [lookup],
    system: "Child",
    hooks,
  });
async function recorded() {
  const entries: TraceEntry[] = [];
  const hooks = recordingHooks({ write: (entry) => void entries.push(entry) });
  const script: ProviderResult[] = [
    call("lookup", { id: "a" }, "c1"),
    {
      content: "",
      toolCalls: [
        { id: "c2", name: "lookup", args: { id: "bad" } },
        { id: "c3", name: "helper", args: { task: "help" } },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 5 },
    },
    say("All done"),
  ];
  await run({
    provider: createFakeProvider((_request, n) => script[n - 1] ?? say("x")),
    tools: [lookup, helper(hooks)],
    identity,
    input: "Find a",
    history: [{ role: "user", content: "Earlier" }],
    system: "Help",
    signal: AbortSignal.timeout(5000),
    limits: { maxToolOutput: 1000 },
    hooks,
  });
  const lines = entries.map((entry) => JSON.stringify(entry));
  return { lines, trace: await readTrace(lines) };
}
const firstModel = (trace: Awaited<ReturnType<typeof readTrace>>, n = 0) =>
  trace.steps.filter((step) => step.type === "model" && !step.runPath.length)[n]
    ?.seq;

describe("replayTrace", () => {
  it("replays a recorded run, sub-agents included, without a model", async () => {
    const { trace } = await recorded();
    const replay = await replayTrace(trace);
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toEqual({ status: "completed", text: "All done" });
    expect(replay.recorded).toEqual(replay.result);
    const child = await replayTrace(trace, { runPath: ["c3"] });
    expect(child.divergence).toBeUndefined();
    expect(child.result).toEqual({ status: "completed", text: "child done" });
  });

  it("names the step and field where a change diverges", async () => {
    const { trace } = await recorded();
    const system = await replayTrace(trace, { system: "Other" });
    expect(system.result.status).toBe("cancelled");
    expect(system.divergence).toMatchObject({
      seq: firstModel(trace),
      path: "request.system",
      expected: "Help",
      actual: "Other",
    });
    expect(system.divergence?.message).toBe(
      `Diverged at step ${String(firstModel(trace))}: request.system was "Help", now "Other"`,
    );
    const tools = await replayTrace(trace, {
      tools: [
        readTool({
          ...lookup.spec,
          input: z.object({ id: z.string() }),
          description: "Find a record",
          authorize: () => Promise.resolve(true),
          execute: () => Promise.resolve(""),
        }),
        helper(recordingHooks({ write: () => undefined })),
      ],
    });
    expect(tools.divergence?.path).toBe("request.tools[0].description");
    const output = await replayTrace(trace, {
      hooks: { afterTool: (_call, content) => `${content}!` },
    });
    expect(output.divergence).toMatchObject({
      seq: firstModel(trace, 1),
      path: "request.messages[3].content",
    });
  });

  it("forks at a round with a new prompt and a live model", async () => {
    const { trace } = await recorded();
    const model = createFakeProvider((_request, n) =>
      n === 1 ? call("lookup", { id: "new" }, "n1") : say("forked"),
    );
    const fork = await replayTrace(trace, {
      fork: { at: 2, provider: model },
      system: "New",
    });
    expect(fork.divergence).toBeUndefined();
    expect(fork.result).toEqual({ status: "completed", text: "forked" });
    expect(model.requests[0]?.system).toBe("New");
    expect(model.requests[0]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: "record a",
    });
    expect(model.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("not_recorded") as unknown,
    });
  });

  it("rejects resumed runs and unknown run paths", async () => {
    const { trace } = await recorded();
    await expect(replayTrace(trace, { runPath: ["nope"] })).rejects.toThrow(
      "no run at that path",
    );
    const resumed = {
      ...trace,
      steps: trace.steps.map((step) =>
        step.type === "run_started" ? { ...step, resumed: true } : step,
      ),
    };
    await expect(replayTrace(resumed)).rejects.toThrow("resumed");
  });
});

async function traceOf(options: Partial<Parameters<typeof run>[0]>) {
  const entries: TraceEntry[] = [];
  await run({
    provider: createFakeProvider(() => say("done")),
    tools: [lookup],
    identity,
    input: "Go",
    system: "Help",
    signal: AbortSignal.timeout(5000),
    ...options,
    hooks: recordingHooks({ write: (entry) => void entries.push(entry) }),
  });
  return readTrace(entries.map((entry) => JSON.stringify(entry)));
}

describe("faithful replays", () => {
  it("replays truncated tool output", async () => {
    const trace = await traceOf({
      provider: createFakeProvider((_request, n) =>
        n === 1 ? call("lookup", { id: "a".repeat(300) }, "c1") : say("ok"),
      ),
      limits: { maxToolOutput: 100 },
    });
    expect(JSON.stringify(trace.steps)).toContain("[truncated");
    expect((await replayTrace(trace)).divergence).toBeUndefined();
  });

  it("replays a run that summarized before its first round", async () => {
    const trace = await traceOf({
      provider: createFakeProvider((request) =>
        request.tools.length ? say("ok") : say("summary"),
      ),
      history: Array.from({ length: 6 }, (_, n) => ({
        role: "user" as const,
        content: `${String(n)} ${"x".repeat(400)}`,
      })),
      summarize: {},
      limits: { maxContextChars: 1500 },
    });
    expect(
      trace.steps.some((step) => step.type === "model" && step.purpose),
    ).toBe(true);
    const replay = await replayTrace(trace);
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toEqual({ status: "completed", text: "ok" });
  });

  it("replays a cancelled run up to where it stopped", async () => {
    const controller = new AbortController();
    const trace = await traceOf({
      provider: createFakeProvider((request, n) => {
        if (n === 1) return call("lookup", { id: "a" }, "c1");
        controller.abort();
        return new Promise<ProviderResult>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }),
      signal: controller.signal,
    });
    const replay = await replayTrace(trace);
    expect(replay.recorded).toEqual({ status: "cancelled" });
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toEqual({ status: "cancelled" });
  });
});

describe("replays that end early or need options", () => {
  it("replays a run up to its approval suspension", async () => {
    const rename = writeTool({
      name: "rename",
      description: "Rename",
      version: "1",
      input: z.strictObject({ name: z.string() }),
      authorize: () => Promise.resolve(true),
      prepare: ({ name }) => Promise.resolve({ preview: name, version: "1" }),
      execute: () => Promise.resolve("renamed"),
    });
    const trace = await traceOf({
      tools: [lookup, rename],
      provider: createFakeProvider((_request, n) =>
        n === 1
          ? call("lookup", { id: "a" }, "c1")
          : call("rename", { name: "Atlas" }, "c2"),
      ),
      executeWrite: () =>
        Promise.resolve({ status: "awaiting_approval", approvalId: "ap1" }),
    });
    const replay = await replayTrace(trace);
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toMatchObject({
      status: "awaiting_approval",
      approvalId: "ap1",
    });
    expect(replay.result).toEqual(replay.recorded);
    const denied = await replayTrace(trace, {
      hooks: {
        beforeTool: (call) =>
          call.name === "rename" ? { deny: "no" } : undefined,
      },
    });
    expect(denied.divergence?.path).toBe("model calls");
    expect(denied.result.status).toBe("cancelled");
  });

  it("replays output validation retries and returns data", async () => {
    const output = z.object({ n: z.number() });
    const trace = await traceOf({
      output,
      provider: createFakeProvider((_request, n) =>
        n === 1 ? say("not json") : say('{"n": 1}'),
      ),
    });
    const replay = await replayTrace(trace, { output });
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toMatchObject({
      status: "completed",
      data: { n: 1 },
    });
  });

  it("replays tool output with images", async () => {
    const screen = readTool({
      name: "screen",
      description: "Screenshot",
      input: z.object({}),
      authorize: () => Promise.resolve(true),
      execute: () =>
        Promise.resolve([
          { type: "text" as const, text: "screen" },
          {
            type: "image" as const,
            mimeType: "image/png" as const,
            data: "iVBORw0KGgo=",
          },
        ]),
    });
    const trace = await traceOf({
      tools: [screen],
      provider: createFakeProvider((_request, n) =>
        n === 1 ? call("screen", {}, "c1") : say("seen"),
      ),
    });
    const replay = await replayTrace(trace);
    expect(replay.divergence).toBeUndefined();
    expect(replay.result).toEqual({ status: "completed", text: "seen" });
  });
});

describe("yada trace", () => {
  it("replays and forks a trace file", async () => {
    vi.stubEnv("YADA_HOME", await mkdtemp(join(tmpdir(), "yada-home-")));
    const dir = await mkdtemp(join(tmpdir(), "yada-trace-cli-"));
    const file = join(dir, "run.jsonl");
    await writeFile(file, (await recorded()).lines.join("\n") + "\n");
    await writeFile(join(dir, "system.md"), "New");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((text: string) => {
      out.push(text);
    });
    vi.spyOn(console, "error").mockImplementation((text: string) => {
      out.push(text);
    });
    expect(await traceCommand(["replay", file])).toBe(0);
    expect(out.pop()).toBe("Replay matches the recording (completed).");
    expect(await traceCommand(["replay"])).toBe(2);
    expect(await traceCommand(["replay", file, "--at", "1"])).toBe(2);
    expect(await traceCommand(["fork", file, "--at", "9"])).toBe(2);
    expect(out.pop()).toBe("--at must be a round from 1 to 3");
    const forked = join(dir, "fork.jsonl");
    expect(
      await traceCommand([
        "fork",
        file,
        "--at",
        "3",
        "--system",
        join(dir, "system.md"),
        "--out",
        forked,
      ]),
    ).toBe(0);
    expect(out.pop()).toBe("forked");
    const { steps } = await readTrace(forked);
    expect(steps.at(-1)).toMatchObject({
      type: "finished",
      result: { status: "completed", text: "forked" },
    });
    live.script = [{ content: "", toolCalls: [], finishReason: "length" }];
    expect(await traceCommand(["fork", file, "--at", "1"])).toBe(1);
    expect(out.pop()).toBe("The run ended with invalid_response.");
  });
});
