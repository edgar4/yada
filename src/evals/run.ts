import { isDeepStrictEqual } from "node:util";
import { run, type ProviderAdapter, type ProviderResult } from "../index.js";
import { usageCostMicros } from "../core/limits.js";
import type { Scenario } from "./scenario.js";

export type EvalResult = {
  name: string;
  pass: boolean;
  failures: string[];
  inputTokens: number;
  outputTokens: number;
};

const matches = (actual: unknown, expected: Record<string, unknown>) =>
  typeof actual === "object" &&
  actual !== null &&
  Object.entries(expected).every(([key, value]) =>
    isDeepStrictEqual((actual as Record<string, unknown>)[key], value),
  );

const graderSystem =
  'You grade the final answer of an AI agent against a rubric. Reply with only JSON: {"pass": true or false, "reason": "<one sentence>"}.';
async function grade(
  grader: ProviderAdapter,
  rubric: string,
  answer: string,
  calls: unknown,
  signal: AbortSignal,
) {
  const result = await grader.complete({
    system: graderSystem,
    messages: [
      {
        role: "user",
        content: `Rubric:\n${rubric}\n\nFinal answer:\n${answer}\n\nTool calls:\n${JSON.stringify(calls)}`,
      },
    ],
    tools: [],
    signal,
  });
  const verdict = /\{[\s\S]*?\}/.exec(result.content)?.[0];
  try {
    const { pass, reason } = JSON.parse(verdict ?? "") as {
      pass?: unknown;
      reason?: unknown;
    };
    if (typeof pass === "boolean")
      return pass
        ? undefined
        : `rubric: ${typeof reason === "string" ? reason : "failed"}`;
  } catch {
    return "rubric: the grader gave no verdict";
  }
  return "rubric: the grader gave no verdict";
}

export async function runScenario(
  scenario: Scenario,
  provider: ProviderAdapter,
  timeoutMs = 120_000,
  options: { pricing?: Pricing; grader?: ProviderAdapter } = {},
): Promise<EvalResult> {
  const results: ProviderResult[] = [];
  const streaming = provider.stream?.bind(provider);
  const recording: ProviderAdapter = {
    name: provider.name,
    capabilities: provider.capabilities,
    ...(streaming
      ? {
          stream: async function* (request) {
            const result = yield* streaming(request);
            results.push(result);
            return result;
          },
        }
      : {}),
    complete: async (request) => {
      const result = await provider.complete(request);
      results.push(result);
      return result;
    },
  };
  const failures: string[] = [];
  try {
    const { tools, system, executeWrite } = await scenario.build(recording);
    let rounds = 0;
    const signal = AbortSignal.timeout(timeoutMs);
    const outcome = await run({
      provider: recording,
      tools,
      identity: { actorId: "eval", tenantId: "eval" },
      input: scenario.input,
      ...(scenario.history ? { history: scenario.history } : {}),
      ...scenario.run,
      system: system ?? "You are a concise assistant. Use the provided tools.",
      signal,
      ...(executeWrite ? { executeWrite } : {}),
      hooks: {
        onEvent(event) {
          if (event.type === "round_started") rounds = event.round;
          return undefined;
        },
      },
    });
    const { expect } = scenario;
    if (outcome.status !== expect.status)
      failures.push(`status ${outcome.status}, expected ${expect.status}`);
    if (
      expect.text !== undefined &&
      !(
        outcome.status === "completed" &&
        outcome.text.toLowerCase().includes(expect.text.toLowerCase())
      )
    )
      failures.push(`final text lacks "${expect.text}"`);
    const made = results.flatMap((result) => result.toolCalls);
    const called = (wanted: { name: string; args?: Record<string, unknown> }) =>
      made.some(
        (made) =>
          made.name === wanted.name &&
          (!wanted.args || matches(made.args, wanted.args)),
      );
    const describe = (wanted: {
      name: string;
      args?: Record<string, unknown>;
    }) =>
      `${wanted.name} call${wanted.args ? ` with ${JSON.stringify(wanted.args)}` : ""}`;
    for (const wanted of expect.calls ?? [])
      if (!called(wanted)) failures.push(`no ${describe(wanted)}`);
    for (const unwanted of expect.notCalls ?? [])
      if (called(unwanted)) failures.push(`unexpected ${describe(unwanted)}`);
    if (expect.maxRounds !== undefined && rounds > expect.maxRounds)
      failures.push(
        `${String(rounds)} rounds, at most ${String(expect.maxRounds)} expected`,
      );
    const tokens = results.reduce(
      (sum, r) =>
        sum + (r.usage?.inputTokens ?? 0) + (r.usage?.outputTokens ?? 0),
      0,
    );
    if (expect.maxTokens !== undefined && tokens > expect.maxTokens)
      failures.push(
        `${String(tokens)} tokens, at most ${String(expect.maxTokens)} expected`,
      );
    if (expect.maxCostMicros !== undefined) {
      const { pricing } = options;
      const cost =
        pricing &&
        Math.round(
          results.reduce(
            (sum, r) => sum + (r.usage ? usageCostMicros(pricing, r.usage) : 0),
            0,
          ),
        );
      if (cost === undefined) failures.push("maxCostMicros needs pricing");
      else if (cost > expect.maxCostMicros)
        failures.push(
          `cost ${String(cost)} micros, at most ${String(expect.maxCostMicros)} expected`,
        );
    }
    const checked = await expect.check?.(outcome, made);
    if (checked) failures.push(checked);
    if (expect.rubric && options.grader) {
      const verdict = await grade(
        options.grader,
        expect.rubric,
        outcome.status === "completed"
          ? outcome.text
          : `(run ${outcome.status})`,
        made,
        signal,
      );
      if (verdict) failures.push(verdict);
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  return {
    name: scenario.name,
    pass: !failures.length,
    failures,
    inputTokens: results.reduce(
      (sum, r) => sum + (r.usage?.inputTokens ?? 0),
      0,
    ),
    outputTokens: results.reduce(
      (sum, r) => sum + (r.usage?.outputTokens ?? 0),
      0,
    ),
  };
}

export type Pricing = { inputMicrosPer1k: number; outputMicrosPer1k: number };
export type EvalSummary = {
  scenario: string;
  runs: number;
  passes: number;
  passRate: number;
  inputTokens: number;
  outputTokens: number;
  costMicros?: number;
  failures: string[];
};

export function summarize(
  results: EvalResult[],
  pricing?: Pricing,
): EvalSummary[] {
  const names = [...new Set(results.map((r) => r.name))];
  return names.map((scenario) => {
    const group = results.filter((r) => r.name === scenario);
    const sum = (key: "inputTokens" | "outputTokens") =>
      group.reduce((total, r) => total + r[key], 0);
    const passes = group.filter((r) => r.pass).length;
    return {
      scenario,
      runs: group.length,
      passes,
      passRate: passes / group.length,
      inputTokens: sum("inputTokens"),
      outputTokens: sum("outputTokens"),
      ...(pricing && {
        costMicros: Math.round(
          (sum("inputTokens") * pricing.inputMicrosPer1k +
            sum("outputTokens") * pricing.outputMicrosPer1k) /
            1000,
        ),
      }),
      failures: [...new Set(group.flatMap((r) => r.failures))],
    };
  });
}
