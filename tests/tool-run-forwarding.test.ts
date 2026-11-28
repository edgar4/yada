import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentTool,
  confirmTool,
  createFakeProvider,
  readTool,
  run,
  writeTool,
} from "../src/index.js";
import type { ProviderResult, ToolRun } from "../src/index.js";
import type { ActionExecutor } from "../src/core/action.js";
import { actionExecutor } from "../src/service/actions.js";
import { storageFixture } from "./helpers/storage.js";
const identity = { actorId: "a", tenantId: "t" };
const say = (content: string): ProviderResult => ({
  content,
  toolCalls: [],
  finishReason: "stop",
});
const call = (name: string): ProviderResult => ({
  content: "",
  toolCalls: [{ id: "c1", name, args: {} }],
  finishReason: "tool_calls",
});
const caller = (name: string) =>
  createFakeProvider((_request, n) => (n === 1 ? call(name) : say("done")));
const start = (
  tools: Parameters<typeof run>[0]["tools"],
  extra: Partial<Parameters<typeof run>[0]> = {},
) => {
  const provider = caller(tools[0]?.spec.name ?? "");
  return {
    provider,
    result: run({
      provider,
      tools,
      identity,
      input: "x",
      system: "s",
      signal: AbortSignal.timeout(5000),
      ...extra,
    }),
  };
};

describe("confirmed tools", () => {
  it("receive the run context from the executor", async () => {
    let seen: ToolRun | undefined;
    const lookup = readTool({
      name: "lookup",
      description: "d",
      input: z.strictObject({}),
      authorize: () => Promise.resolve(true),
      execute: (_args, _identity, _signal, toolRun) => {
        seen = toolRun;
        return Promise.resolve("found");
      },
    });
    const executeWrite: ActionExecutor = async (
      tool,
      toolCall,
      signal,
      toolRun,
    ) =>
      tool.execute(toolCall.args, {
        identity,
        signal,
        operationId: "o",
        version: "1",
        ...(toolRun ? { run: toolRun } : {}),
      });
    const { result } = start([confirmTool(lookup)], {
      executeWrite,
      limits: { maxToolOutput: 77 },
    });
    expect(await result).toEqual({ status: "completed", text: "done" });
    expect(seen?.maxOutput).toBe(77);
    expect(seen?.addUsage).toBeTypeOf("function");
  });

  it("keep the sub-agent depth limit", () => {
    const sub = (
      name: string,
      tools: Parameters<typeof agentTool>[0]["tools"],
    ) =>
      agentTool({
        name,
        description: "d",
        system: "s",
        provider: createFakeProvider(() => say("x")),
        tools,
      });
    const inner = sub("inner", []);
    const middle = sub("middle", [confirmTool(inner)]);
    expect(() => sub("outer", [confirmTool(middle)])).toThrow(
      "nested too deeply",
    );
  });
});

describe("write tool timeouts", () => {
  it("time out like reads", async () => {
    const save = writeTool({
      name: "save",
      description: "d",
      version: "1",
      input: z.strictObject({}),
      authorize: () => Promise.resolve(true),
      prepare: () => Promise.resolve({ preview: "p", version: "1" }),
      execute: () => Promise.resolve("saved"),
    });
    const executeWrite: ActionExecutor = (_tool, _call, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(signal.reason as Error);
        });
      });
    const { provider, result } = start([save], {
      executeWrite,
      limits: { toolTimeoutMs: 20 },
    });
    expect(await result).toEqual({ status: "completed", text: "done" });
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain(
      "timeout",
    );
  });
});

describe("remaining cost", () => {
  it("counts the larger of actual spend and reservations once", async () => {
    let remaining: number | undefined;
    const lookup = readTool({
      name: "lookup",
      description: "d",
      input: z.strictObject({}),
      authorize: () => Promise.resolve(true),
      execute: (_args, _identity, _signal, toolRun) => {
        remaining = toolRun?.remainingCostMicros;
        return Promise.resolve("found");
      },
    });
    const provider = createFakeProvider((_request, n) =>
      n === 1
        ? { ...call("lookup"), usage: { inputTokens: 50, outputTokens: 0 } }
        : say("done"),
    );
    await run({
      provider,
      tools: [lookup],
      identity,
      input: "x",
      system: "s",
      signal: AbortSignal.timeout(5000),
      limits: {
        maxCostMicros: 1000,
        costPerCallMicros: 100,
        pricing: { inputMicrosPer1k: 1000, outputMicrosPer1k: 0 },
      },
    });
    expect(remaining).toBe(900);
  });
});

it("durable executor forwards the run context to approved tools", async () => {
  const s = await storageFixture("sqlite");
  let seen: ToolRun | undefined;
  const tool = writeTool({
    name: "send",
    description: "d",
    version: "1",
    input: z.strictObject({}),
    authorize: () => Promise.resolve(true),
    prepare: () => Promise.resolve({ preview: "p", version: "1" }),
    execute: (_args, context) => {
      seen = context.run;
      return Promise.resolve("sent");
    },
  });
  const invoke = actionExecutor(s.storage.actions, s.identity, "run");
  const toolCall = { id: "c1", name: "send", args: {} };
  const signal = AbortSignal.timeout(3000);
  const pending = await invoke(tool, toolCall, signal);
  if (typeof pending === "string") throw new Error("expected approval");
  await s.storage.actions.decide(s.identity, pending.approvalId, true);
  const toolRun = { maxOutput: 5 } as ToolRun;
  expect(await invoke(tool, toolCall, signal, toolRun)).toBe("sent");
  expect(seen).toBe(toolRun);
});
