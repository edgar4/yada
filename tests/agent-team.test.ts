import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agentTeam, createFakeProvider, readTool } from "../src/index.js";
import { identity } from "./helpers/fixtures.js";

const signal = new AbortController().signal;

describe("agentTeam", () => {
  it("runs jobs with a concurrency cap and keeps their order", async () => {
    let active = 0;
    let peak = 0;
    const provider = createFakeProvider(async (request) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return {
        content: `${request.system.split(".")[0] ?? ""}: ${JSON.stringify(request.messages[0])}`,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 1 },
      };
    });
    const team = agentTeam({
      provider,
      tools: [],
      identity,
      concurrency: 2,
      roles: [{ name: "checker", description: "d", system: "Check it." }],
    });
    const reports = await team.run(
      [{ task: "a" }, { task: "b" }, { task: "c", role: "checker" }],
      signal,
    );
    expect(reports[0]).toContain('"a"');
    expect(reports[1]).toContain('"b"');
    expect(reports[2]).toMatch(/^Check it: .*"c"/);
    expect(peak).toBe(2);
    expect(team.usage).toEqual({ inputTokens: 30, outputTokens: 3 });
  });

  it("stops a job when the shared budget runs out", async () => {
    const provider = createFakeProvider((_request, n) => ({
      content: "",
      toolCalls: [{ id: `c${String(n)}`, name: "missing", args: {} }],
      finishReason: "tool_calls",
      usage: { inputTokens: 1000, outputTokens: 0 },
    }));
    const team = agentTeam({
      provider,
      tools: [],
      identity,
      limits: {
        maxCostMicros: 1500,
        pricing: { inputMicrosPer1k: 1000, outputMicrosPer1k: 0 },
      },
    });
    const [report] = await team.run([{ task: "loop" }], signal);
    expect(report).toContain("limit");
  });

  it("counts running jobs' shares when a later job starts", async () => {
    const provider = createFakeProvider(async (request, n) => {
      if (JSON.stringify(request.messages[0]).includes("slow"))
        await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        content: "",
        toolCalls: [{ id: `c${String(n)}`, name: "noop", args: {} }],
        finishReason: "tool_calls",
        usage: { inputTokens: 100, outputTokens: 0 },
      };
    });
    const team = agentTeam({
      provider,
      tools: [
        readTool({
          name: "noop",
          description: "d",
          input: z.strictObject({}),
          authorize: () => Promise.resolve(true),
          execute: () => Promise.resolve("ok"),
        }),
      ],
      identity,
      concurrency: 2,
      maxRounds: 200,
      limits: {
        maxCostMicros: 10_000,
        pricing: { inputMicrosPer1k: 1000, outputMicrosPer1k: 0 },
      },
    });
    await team.run([{ task: "slow" }, { task: "a" }, { task: "b" }], signal);
    expect(team.usage.inputTokens).toBeLessThanOrEqual(10_300);
  });

  it("gives a lone job the whole budget", async () => {
    const provider = createFakeProvider((_request, n) => ({
      content: "",
      toolCalls: [{ id: `c${String(n)}`, name: "noop", args: {} }],
      finishReason: "tool_calls",
      usage: { inputTokens: 100, outputTokens: 0 },
    }));
    const team = agentTeam({
      provider,
      tools: [
        readTool({
          name: "noop",
          description: "d",
          input: z.strictObject({}),
          authorize: () => Promise.resolve(true),
          execute: () => Promise.resolve("ok"),
        }),
      ],
      identity,
      concurrency: 4,
      maxRounds: 200,
      limits: {
        maxCostMicros: 1000,
        pricing: { inputMicrosPer1k: 1000, outputMicrosPer1k: 0 },
      },
    });
    await team.run([{ task: "one" }], signal);
    expect(team.usage.inputTokens).toBeGreaterThanOrEqual(1000);
  });

  it("cancels the other jobs when one throws", async () => {
    let aborted = false;
    const provider = createFakeProvider(
      (request) =>
        new Promise((resolve) => {
          request.signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ content: "x", toolCalls: [], finishReason: "stop" });
          });
        }),
    );
    const team = agentTeam({ provider, tools: [], identity });
    await expect(
      team.run([{ task: "slow" }, { task: "x", role: "nope" }], signal),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(provider.requests.every(() => aborted)).toBe(true);
  });
});
