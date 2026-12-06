import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentControlTools,
  createFakeProvider,
  delegateTool,
  readTool,
  run,
} from "../src/index.js";
import type { ProviderRequest, Turn } from "../src/index.js";
import { runDurable } from "../src/storage/durable-run.js";
import { subRunId, type RunStore } from "../src/storage/runs.js";
import { CheckpointError } from "../src/core/checkpoint.js";
import { storageFixture } from "./helpers/storage.js";
import { call, expireLeases, gate, identity, say } from "./helpers/fixtures.js";

const signal = new AbortController().signal;
const last = (request: ProviderRequest) =>
  JSON.stringify(request.messages.at(-1));
const background = (task: string, id = "c1") =>
  call("agent", { task, background: true }, id);

function children() {
  const { release, waiting } = gate();
  const aborted: string[] = [];
  const provider = createFakeProvider(async (request) => {
    const task = JSON.stringify(request.messages[0]);
    const stop = () => aborted.push(task);
    request.signal.addEventListener("abort", stop);
    await Promise.race([
      waiting,
      new Promise((resolve) => {
        request.signal.addEventListener("abort", resolve);
      }),
    ]);
    request.signal.removeEventListener("abort", stop);
    return say(`report for ${task}`);
  });
  return {
    release,
    aborted,
    tools: [delegateTool({ provider, tools: [] }), ...agentControlTools()],
  };
}

describe("background sub-agents", () => {
  it("runs while the parent works and returns reports from wait_agents", async () => {
    const { release, tools } = children();
    const parent = createFakeProvider((request, n) => {
      if (n === 1) return background("alpha");
      if (n === 2) return call("list_agents", {}, "c2");
      if (n === 3) {
        release();
        return call("wait_agents", {}, "c3");
      }
      return say(last(request));
    });
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(last(parent.requests[1] as ProviderRequest)).toContain(
      "Started general sub-agent c1",
    );
    expect(last(parent.requests[2] as ProviderRequest)).toContain(
      "c1 · general · running",
    );
    expect(result).toMatchObject({
      status: "completed",
      text: expect.stringContaining("report for") as string,
    });
  });

  it("reminds once about unread reports, then stops the rest", async () => {
    const { aborted, tools } = children();
    const parent = createFakeProvider((_request, n) =>
      n === 1 ? background("beta") : say(`answer ${String(n)}`),
    );
    const persisted: Turn[][] = [];
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
      persist: (checkpoint) => {
        persisted.push(checkpoint.messages);
        return Promise.resolve();
      },
    });
    expect(last(parent.requests[2] as ProviderRequest)).toContain(
      "[sub-agents still running]",
    );
    expect(result).toEqual({ status: "completed", text: "answer 3" });
    expect(aborted).toHaveLength(1);
  });

  it("caps running background sub-agents and stops one on request", async () => {
    const { aborted, release, tools } = children();
    const parent = createFakeProvider((request, n) =>
      n === 1
        ? {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "a",
                name: "agent",
                args: { task: "one", background: true },
              },
              {
                id: "b",
                name: "agent",
                args: { task: "two", background: true },
              },
            ],
          }
        : n === 2
          ? call("stop_agent", { id: "a" }, "c2")
          : n === 3
            ? call("stop_agent", { id: "a" }, "c3")
            : (release(), say(JSON.stringify(request.messages.slice(-5)))),
    );
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
      limits: { maxParallelTools: 1 },
    });
    const text = result.status === "completed" ? result.text : "";
    expect(text).toContain("busy");
    expect(text).toContain("Stopped sub-agent a");
    expect(text).toContain("not_found");
    expect(aborted).toHaveLength(1);
  });

  it("restarts background sub-agents when a run resumes", async () => {
    const { release, tools } = children();
    release();
    const parent = createFakeProvider((request, n) =>
      n === 1 ? call("wait_agents", {}, "c2") : say(last(request)),
    );
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "unused",
      system: "p",
      signal,
      checkpoint: {
        version: 1,
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "c1",
                name: "agent",
                args: { task: "gamma", background: true },
              },
              {
                id: "c3",
                name: "agent",
                args: { task: "delta", background: true },
              },
            ],
          },
          ...["c1", "c3"].map((id) => ({
            role: "tool" as const,
            toolCallId: id,
            name: "agent",
            content: `Started general sub-agent ${id} in the background.`,
          })),
        ],
        pending: [],
        rounds: 1,
        calls: 2,
        background: ["c1", "c3", "ghost"],
      },
      limits: { maxParallelTools: 1 },
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("gamma") as string,
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("delta") as string,
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("could not be restarted") as string,
    });
  });

  it("waits for sub-agents started earlier in the same reply", async () => {
    const { release, tools } = children();
    release();
    const parent = createFakeProvider((request, n) =>
      n === 1
        ? {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "a",
                name: "agent",
                args: { task: "one", background: true },
              },
              { id: "w", name: "wait_agents", args: {} },
            ],
          }
        : say(last(request)),
    );
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("report for") as string,
    });
  });

  it("splits the remaining budget across free slots", async () => {
    const seen: (number | undefined)[] = [];
    const spawn = readTool({
      name: "spawn",
      description: "d",
      input: z.strictObject({}),
      authorize: () => Promise.resolve(true),
      execute: (_args, _identity, _signal, toolRun) => {
        toolRun?.background?.("x", (child) => {
          seen.push(child.remainingCostMicros);
          return new Promise(() => undefined);
        });
        return Promise.resolve("ok");
      },
    });
    const parent = createFakeProvider((_request, n) =>
      n < 3 ? call("spawn", {}, `s${String(n)}`) : say("done"),
    );
    await run({
      provider: parent,
      tools: [spawn, ...agentControlTools()],
      identity,
      input: "go",
      system: "p",
      signal,
      limits: {
        maxCostMicros: 1000,
        pricing: { inputMicrosPer1k: 0, outputMicrosPer1k: 0 },
      },
    });
    expect(seen).toEqual([200, 200]);
  });

  it("refuses background mode without runtime support", async () => {
    const tool = delegateTool({
      provider: createFakeProvider(() => say("x")),
      tools: [],
    });
    expect(
      await tool.execute({ task: "t", background: true }, identity, signal),
    ).toContain("unsupported");
    const [wait] = agentControlTools();
    expect(await wait?.execute({}, identity, signal)).toContain(
      "No background sub-agents",
    );
  });

  it("keeps a durable child's result across a parent crash", async () => {
    const s = await storageFixture("sqlite");
    const child = createFakeProvider(() => ({
      ...say("child done"),
      usage: { inputTokens: 5, outputTokens: 5 },
    }));
    const parent = createFakeProvider(async (request, n) => {
      if (n === 1) return background("delta");
      if (n !== 2) return say(last(request));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return call("wait_agents", {}, "c2");
    });
    const options = (store: RunStore) => ({
      provider: parent,
      tools: [
        delegateTool({ provider: child, tools: [] }),
        ...agentControlTools(),
      ],
      identity: s.identity,
      input: "go",
      system: "p",
      runId: "p",
      profileId: "v1",
      leaseMs: 60_000,
      store,
      signal: AbortSignal.timeout(5000),
      limits: {
        maxCostMicros: 1_000_000,
        pricing: { inputMicrosPer1k: 1, outputMicrosPer1k: 1 },
      },
    });
    const crashing = {
      ...s.storage.runs,
      save: (...args: Parameters<RunStore["save"]>) =>
        args[1] === "p" &&
        args[3].messages.some(
          (turn) => turn.role === "tool" && turn.toolCallId === "c2",
        )
          ? Promise.reject(new CheckpointError())
          : s.storage.runs.save(...args),
    } satisfies RunStore;
    await expect(runDurable(options(crashing))).rejects.toThrow();
    expireLeases(61_000);
    const result = await runDurable(options(s.storage.runs));
    expect(result).toMatchObject({
      text: expect.stringContaining("child done") as string,
    });
    expect(child.requests).toHaveLength(1);
    expect(
      (await s.storage.runs.load(s.identity, "p"))?.checkpoint?.usage,
    ).toEqual({ inputTokens: 5, outputTokens: 5 });
    expect(
      (await s.storage.runs.load(s.identity, subRunId("p", "c1")))?.checkpoint
        ?.outcome,
    ).toEqual({ status: "completed", text: "child done" });
  });
});
