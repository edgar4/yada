import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  agentControlTools,
  agentTool,
  composeHooks,
  createFakeProvider,
  delegateTool,
  readTool,
  run,
  ToolCallError,
  type ProviderResult,
  type RunHooks,
} from "../src/index.js";
import {
  fileSink,
  readTrace,
  recordingHooks,
  recordSink,
  redactKeys,
  type TraceEntry,
  type TraceSink,
} from "../src/entries/trace.js";
import { runDurable } from "../src/storage/durable-run.js";
import { call, identity, say } from "./helpers/fixtures.js";
import { drivers, storageFixture } from "./helpers/storage.js";

const lookup = readTool({
  name: "lookup",
  description: "Look up a record",
  input: z.strictObject({ id: z.string(), email: z.string().optional() }),
  authorize: () => Promise.resolve(true),
  execute: ({ id, email }) =>
    id === "bad"
      ? Promise.reject(
          new ToolCallError("no record", "request_failed", "received"),
        )
      : Promise.resolve(JSON.stringify({ id, email, found: true })),
});
const script: ProviderResult[] = [
  {
    ...call("lookup", { id: "a", email: "ann@example.com" }, "c1"),
    usage: { inputTokens: 5, outputTokens: 2 },
  },
  call("lookup", { id: "bad" }, "c2"),
  say("Record a found"),
];
const memorySink = () => {
  const entries: TraceEntry[] = [];
  const sink: TraceSink = { write: (entry) => void entries.push(entry) };
  return { entries, sink };
};
const go = (hooks: RunHooks, results = script) => {
  const provider = createFakeProvider(
    (_request, n) => results[n - 1] ?? say("done"),
  );
  return {
    provider,
    result: run({
      provider,
      tools: [lookup],
      identity,
      input: "Find a",
      system: "Help",
      signal: AbortSignal.timeout(5000),
      hooks,
    }),
  };
};
const normalize = (entries: readonly TraceEntry[]) =>
  entries.map((entry) => {
    if (!("seq" in entry)) {
      const { traceId, startedAt, yadaVersion, ...rest } = entry;
      return {
        ...rest,
        traceId: typeof traceId,
        startedAt: typeof startedAt,
        yadaVersion: typeof yadaVersion,
      };
    }
    const { at, ...rest } = entry;
    expect(typeof at).toBe("number");
    if ("durationMs" in rest) {
      const { durationMs, ...kept } = rest;
      expect(durationMs).toBeGreaterThanOrEqual(0);
      return kept;
    }
    return rest;
  });

describe("recordingHooks", () => {
  it("records a run with two tool rounds and a failed tool", async () => {
    const { entries, sink } = memorySink();
    const { result } = go(recordingHooks(sink, { model: "fake-1" }));
    expect(await result).toEqual({
      status: "completed",
      text: "Record a found",
    });
    expect(normalize(entries)).toMatchSnapshot();
  });

  it("records the request as changed by earlier hooks", async () => {
    const { entries, sink } = memorySink();
    const { provider, result } = go(
      composeHooks(
        { beforeModel: (request) => ({ ...request, system: "Edited" }) },
        recordingHooks(sink),
      ),
    );
    await result;
    expect(provider.requests[0]?.system).toBe("Edited");
    const systems = entries.flatMap((entry) =>
      "type" in entry && entry.type === "model" ? [entry.request.system] : [],
    );
    expect(systems).toEqual(["Edited", "Edited", "Edited"]);
  });

  it("records parallel sub-agents under their parent call ids", async () => {
    const { entries, sink } = memorySink();
    const recorder = recordingHooks(sink);
    const child = createFakeProvider((request) =>
      request.messages.length === 1
        ? call("lookup", { id: "a" }, "k1")
        : say("child done"),
    );
    const helper = agentTool({
      name: "helper",
      description: "Helps",
      provider: child,
      tools: [lookup],
      system: "Child",
      hooks: recorder,
    });
    const parent = createFakeProvider((_request, n) =>
      n === 1
        ? {
            content: "",
            toolCalls: [
              { id: "p1", name: "helper", args: { task: "one" } },
              { id: "p2", name: "helper", args: { task: "two" } },
            ],
            finishReason: "tool_calls",
          }
        : say("all done"),
    );
    expect(
      await run({
        provider: parent,
        tools: [helper],
        identity,
        input: "Go",
        system: "Parent",
        signal: AbortSignal.timeout(5000),
        hooks: recorder,
      }),
    ).toEqual({ status: "completed", text: "all done" });
    expect(entries.filter((entry) => !("seq" in entry))).toHaveLength(1);
    const steps = entries.flatMap((entry) => ("seq" in entry ? [entry] : []));
    const seqs = steps.map((step) => step.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    for (const id of ["p1", "p2"]) {
      const own = steps.filter((step) => step.runPath.join() === id);
      expect(own.map((step) => step.type)).toEqual([
        "run_started",
        "round",
        "model",
        "tool",
        "round",
        "model",
        "finished",
      ]);
      expect(own[0]).toMatchObject({ input: id === "p1" ? "one" : "two" });
      expect(own[3]).toMatchObject({ call: { id: "k1" } });
    }
    expect(steps.at(-1)).toMatchObject({ runPath: [], type: "finished" });
  });

  it("records background sub-agents under their call id", async () => {
    const { entries, sink } = memorySink();
    const recorder = recordingHooks(sink);
    const parent = createFakeProvider((_request, n) =>
      n === 1
        ? call("agent", { task: "look", background: true }, "b1")
        : n === 2
          ? call("wait_agents", {}, "w1")
          : say("done"),
    );
    await run({
      provider: parent,
      tools: [
        delegateTool({
          provider: createFakeProvider(() => say("report")),
          tools: [],
          hooks: recorder,
        }),
        ...agentControlTools(),
      ],
      identity,
      input: "Go",
      system: "Parent",
      signal: AbortSignal.timeout(5000),
      hooks: recorder,
    });
    const child = entries.flatMap((entry) =>
      "seq" in entry && entry.runPath.join() === "b1" ? [entry.type] : [],
    );
    expect(child).toEqual(["run_started", "round", "model", "finished"]);
  });

  it("redacts values before they reach the sink", async () => {
    const { entries, sink } = memorySink();
    const { provider, result } = go(
      recordingHooks(sink, { redact: redactKeys(["Email"]) }),
    );
    await result;
    expect(JSON.stringify(provider.requests)).toContain("ann@example.com");
    const written = JSON.stringify(entries);
    expect(written).not.toContain("ann@example.com");
    expect(written).toContain("[redacted]");
  });

  it("redacts truncated JSON and provider metadata", async () => {
    const { entries, sink } = memorySink();
    const provider = createFakeProvider((_request, n) =>
      n === 1
        ? {
            ...call("lookup", { id: "a", email: "ann@example.com" }, "c1"),
            providerMetadata: {
              provider: "x",
              data: { items: [{ email: "ann@example.com" }] },
            },
          }
        : say("done"),
    );
    await run({
      provider,
      tools: [lookup],
      identity,
      input: "Find a",
      system: "Help",
      signal: AbortSignal.timeout(5000),
      limits: { maxToolOutput: 30 },
      hooks: recordingHooks(sink, { redact: redactKeys(["email"]) }),
    });
    expect(JSON.stringify(provider.requests)).toContain("…[truncated");
    expect(JSON.stringify(entries)).not.toContain("ann@");
  });

  it("keeps the run outcome when the sink or redaction throws", async () => {
    const onError = vi.fn();
    const throwing = go(
      recordingHooks(
        {
          write: () => {
            throw new Error("disk full");
          },
        },
        { onError },
      ),
    );
    expect(await throwing.result).toEqual({
      status: "completed",
      text: "Record a found",
    });
    expect(onError).toHaveBeenCalledWith(new Error("disk full"));
    const { entries, sink } = memorySink();
    const failing = vi.fn();
    await go(
      recordingHooks(sink, {
        redact: () => {
          throw new Error("bad rule");
        },
        onError: failing,
      }),
    ).result;
    expect(failing).toHaveBeenCalledWith(new Error("bad rule"));
    expect(entries.filter((entry) => "seq" in entry)).toEqual([]);
  });
});

describe("readTrace", () => {
  it("reads its own file output with full requests", async () => {
    const path = join(
      await mkdtemp(join(tmpdir(), "yada-trace-")),
      "x",
      "run.jsonl",
    );
    const { provider, result } = go(recordingHooks(fileSink(path)));
    await result;
    const raw = (await readFile(path, "utf8")).trim().split("\n");
    const second = JSON.parse(
      raw.find((line) => line.includes('"seq":6')) ?? "{}",
    ) as {
      request?: { keep?: number; tools?: unknown[] };
    };
    expect(second.request?.keep).toBe(1);
    expect(second.request?.tools).toEqual(["lookup"]);
    const trace = await readTrace(path);
    expect(trace.header).toMatchObject({
      format: "yada-trace",
      version: 1,
      provider: "fake",
    });
    const models = trace.steps.flatMap((step) =>
      step.type === "model" ? [step] : [],
    );
    expect(models.map((step) => step.request.messages)).toEqual(
      provider.requests.map((request) => request.messages),
    );
    expect(models.map((step) => step.request.tools)).toEqual(
      provider.requests.map((request) => request.tools),
    );
    expect(await readTrace(raw)).toEqual(trace);
  });

  it("rejects other formats, versions and broken steps", async () => {
    const { entries, sink } = memorySink();
    await go(recordingHooks(sink)).result;
    const lines = entries.map((entry) => JSON.stringify(entry));
    const header = entries[0] as Record<string, unknown>;
    await expect(
      readTrace([
        JSON.stringify({ ...header, format: "other" }),
        ...lines.slice(1),
      ]),
    ).rejects.toThrow("Not a yada-trace version 1 file");
    await expect(
      readTrace([JSON.stringify({ ...header, version: 2 }), ...lines.slice(1)]),
    ).rejects.toThrow("Not a yada-trace version 1 file");
    await expect(
      readTrace([lines[0] ?? "", lines[2] ?? "", lines[1] ?? ""]),
    ).rejects.toThrow("out of order");
    await expect(
      readTrace(lines.filter((line) => !line.includes('"seq":3,'))),
    ).rejects.toThrow();
  });
});

describe.each(drivers)("%s recordSink", (driver) => {
  it("stores traces that readTrace accepts and erasure removes", async () => {
    const s = await storageFixture(driver);
    const traceRun = (actorId: string) =>
      run({
        provider: createFakeProvider(
          (_request, n) => script[n - 1] ?? say("done"),
        ),
        tools: [lookup],
        identity: { ...s.identity, actorId },
        input: "Find a",
        system: "Help",
        signal: AbortSignal.timeout(5000),
        hooks: recordingHooks(recordSink(s.storage.traces)),
      });
    await traceRun(s.identity.actorId);
    await traceRun("other");
    const [listed] = await s.storage.traces.list(s.identity);
    if (!listed) throw new Error("no trace");
    const trace = await readTrace(
      await s.storage.traces.read(s.identity, listed.id),
    );
    expect(trace.header.traceId).toBe(listed.id);
    expect(trace.steps.at(-1)).toMatchObject({
      type: "finished",
      result: { status: "completed" },
    });
    await s.storage.retention.eraseActor(s.identity);
    expect(await s.storage.traces.list(s.identity)).toEqual([]);
    expect(await s.storage.traces.read(s.identity, listed.id)).toEqual([]);
    const other = { ...s.identity, actorId: "other" };
    const [kept] = await s.storage.traces.list(other);
    expect(kept).toBeDefined();
    await s.storage.traces.delete(other, kept?.id ?? "");
    expect(await s.storage.traces.read(other, kept?.id ?? "")).toEqual([]);
    expect(await s.storage.traces.list(other)).toEqual([]);
    await s.storage.traces.append(other, "orphan", {
      seq: 1,
      runPath: [],
      at: 5,
      type: "round",
      round: 1,
    });
    expect(await s.storage.traces.list(other)).toEqual([
      { id: "orphan", startedAt: 5 },
    ]);
  });

  it("links durable sub-agent runs to the parent call", async () => {
    const s = await storageFixture(driver);
    const recorder = recordingHooks(recordSink(s.storage.traces));
    const sub = agentTool({
      name: "sub",
      description: "d",
      system: "Child",
      provider: createFakeProvider((_request, n) =>
        n === 1 ? call("lookup", { id: "a" }, "k1") : say("child done"),
      ),
      tools: [lookup],
      hooks: recorder,
    });
    await runDurable({
      provider: createFakeProvider((_request, n) =>
        n === 1 ? call("sub", { task: "go" }, "c1") : say("parent done"),
      ),
      tools: [sub],
      identity: s.identity,
      input: "Go",
      system: "Parent",
      signal: AbortSignal.timeout(5000),
      hooks: recorder,
      runId: "r1",
      profileId: "p",
      store: s.storage.runs,
    });
    const [listed] = await s.storage.traces.list(s.identity);
    const { steps } = await readTrace(
      await s.storage.traces.read(s.identity, listed?.id ?? ""),
    );
    expect(
      steps
        .filter((step) => step.runPath.join() === "c1")
        .map((step) => step.type),
    ).toEqual([
      "run_started",
      "round",
      "model",
      "tool",
      "round",
      "model",
      "finished",
    ]);
  });
});
