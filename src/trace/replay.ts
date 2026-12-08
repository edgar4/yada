import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
  Identity,
  ProviderAdapter,
  ReadTool,
  RunResult,
  Tool,
  Turn,
} from "../core/contracts.js";
import type { RunHooks } from "../core/hooks.js";
import type { RunLimits } from "../core/limits.js";
import { run } from "../core/runtime.js";
import { toolError } from "../core/tool.js";
import { createFakeProvider } from "../providers/fake.js";
import type { ResolvedModelStep, ResolvedStep, Trace } from "./format.js";

export class TraceDivergence extends Error {
  constructor(
    readonly seq: number | undefined,
    readonly path: string,
    readonly expected: unknown,
    readonly actual: unknown,
  ) {
    const show = (value: unknown) => {
      const text = value === undefined ? "undefined" : JSON.stringify(value);
      return text.length > 200 ? `${text.slice(0, 200)}…` : text;
    };
    super(
      `Diverged${seq === undefined ? "" : ` at step ${String(seq)}`}: ${path} was ${show(expected)}, now ${show(actual)}`,
    );
  }
}
export type Fork = Readonly<{ at: number; provider: ProviderAdapter }>;
type Options = Readonly<{
  runPath?: readonly string[];
  onDivergence?: (divergence: TraceDivergence) => void;
}>;

const plain = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function firstDiff(
  expected: unknown,
  actual: unknown,
  path: string,
): TraceDivergence | undefined {
  if (isDeepStrictEqual(expected, actual)) return undefined;
  if (
    expected &&
    actual &&
    typeof expected === "object" &&
    typeof actual === "object" &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    const a = expected as Record<string, unknown>;
    const b = actual as Record<string, unknown>;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDiff(
        a[key],
        b[key],
        Array.isArray(expected) ? `${path}[${key}]` : `${path}.${key}`,
      );
      if (found) return found;
    }
  }
  return new TraceDivergence(undefined, path, expected, actual);
}
const stepsOf = (trace: Trace, runPath: readonly string[] = []) =>
  trace.steps.filter((step) => isDeepStrictEqual(step.runPath, runPath));
function modelSteps(steps: readonly ResolvedStep[]) {
  let round = 0;
  return steps.flatMap((step) => {
    if (step.type === "round") round = step.round;
    return step.type === "model" ? [{ ...step, round }] : [];
  });
}
const diverge = (
  options: Options,
  seq: number | undefined,
  found: TraceDivergence,
): never => {
  const divergence = new TraceDivergence(
    seq,
    found.path,
    found.expected,
    found.actual,
  );
  options.onDivergence?.(divergence);
  throw divergence;
};

export function replayProvider(
  trace: Trace,
  options: Options & { fork?: Fork } = {},
): ProviderAdapter {
  const models = modelSteps(stepsOf(trace, options.runPath));
  const { fork } = options;
  let live = false;
  const provider = createFakeProvider(async (request, call) => {
    const step: (ResolvedModelStep & { round: number }) | undefined =
      models[call - 1];
    if (fork && (live ||= !step || step.round >= fork.at))
      return fork.provider.complete(request);
    if (!step)
      return diverge(
        options,
        undefined,
        new TraceDivergence(undefined, "model calls", models.length, call),
      );
    const { system, messages, tools } = step.request;
    const found = firstDiff(
      plain(fork ? { messages, tools } : { system, messages, tools }),
      plain({
        ...(fork ? {} : { system: request.system }),
        messages: request.messages,
        tools: request.tools,
      }),
      "request",
    );
    if (found) return diverge(options, step.seq, found);
    if (!step.result)
      throw new Error(
        `The recorded model call at step ${String(step.seq)} failed`,
      );
    return step.result;
  });
  return fork
    ? {
        ...provider,
        name: fork.provider.name,
        get capabilities() {
          return live ? fork.provider.capabilities : provider.capabilities;
        },
      }
    : provider;
}

export function replayTools(
  trace: Trace,
  options: Options & { tools?: readonly Tool[]; strict?: boolean } = {},
): Tool[] {
  const steps = stepsOf(trace, options.runPath);
  const calls = steps.flatMap((step) => (step.type === "tool" ? [step] : []));
  const models = modelSteps(steps);
  const turns = new Map<string, Extract<Turn, { role: "tool" }>>();
  for (const model of models)
    for (const turn of model.request.messages)
      if (turn.role === "tool") turns.set(turn.toolCallId, turn);
  const used = new Set<(typeof calls)[number]>();
  const specs =
    options.tools?.map((tool) => tool.spec) ??
    models.find((model) => !model.purpose)?.request.tools ??
    (options.runPath?.length ? [] : trace.header.tools);
  return specs.map((spec): ReadTool => ({
    spec,
    effect: "read",
    authorize: () => Promise.resolve(true),
    execute(args, _identity, _signal, toolRun) {
      const unused = calls.filter(
        (step) => !used.has(step) && step.call.name === spec.name,
      );
      const step =
        unused.find((item) => item.call.id === toolRun?.callId) ??
        unused.find((item) =>
          isDeepStrictEqual(plain(item.call.args), plain(args)),
        );
      if (!step) {
        if (options.strict ?? true)
          diverge(
            options,
            undefined,
            new TraceDivergence(
              undefined,
              `tool call ${toolRun?.callId ?? spec.name}`,
              "a recorded result",
              args,
            ),
          );
        toolRun?.fail?.();
        return Promise.resolve(
          toolError(
            "not_recorded",
            `The trace has no result for this ${spec.name} call.`,
          ),
        );
      }
      used.add(step);
      if (step.failed) toolRun?.fail?.();
      const turn = turns.get(step.call.id);
      if (turn?.sources) toolRun?.addSources?.(turn.sources);
      return Promise.resolve(turn?.content ?? step.content);
    },
  }));
}

type RunStarted = Extract<ResolvedStep, { type: "run_started" }>;
const recordedSystem = (
  first: ResolvedModelStep | undefined,
  output: z.ZodType | undefined,
) => {
  const system = first?.request.system ?? "";
  const suffix =
    output &&
    `\n\nAnswer with only JSON matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(output))}`;
  return suffix && system.endsWith(suffix)
    ? system.slice(0, -suffix.length)
    : system;
};
export const recordedHistory = (
  started: RunStarted,
  first: ResolvedModelStep | undefined,
): Turn[] => {
  const messages = first?.request.messages ?? [];
  const input: Turn = { role: "user", content: started.input };
  return isDeepStrictEqual(plain(messages.at(-1)), plain(input))
    ? messages.slice(0, -1)
    : [];
};
export function recordedSettings(
  started: RunStarted,
  steps: readonly ResolvedStep[],
  base: RunLimits = started.limits ?? {},
) {
  const longest = Math.max(
    0,
    ...steps.map((step) => (step.type === "tool" ? step.content.length : 0)),
  );
  return {
    limits: {
      ...base,
      maxToolOutput: Math.max(base.maxToolOutput ?? 32_000, longest),
    },
    ...(started.maxRounds ? { maxRounds: started.maxRounds } : {}),
    ...(started.maxToolCalls ? { maxToolCalls: started.maxToolCalls } : {}),
    ...(started.summarize
      ? {
          summarize: started.summarize.keepTurns
            ? { keepTurns: started.summarize.keepTurns }
            : {},
        }
      : {}),
  };
}

export type ReplayResult = {
  result: RunResult;
  recorded?: RunResult;
  divergence?: TraceDivergence;
};
const outcome = (result: RunResult) => {
  const { status } = result;
  return status === "completed"
    ? { status, text: result.text }
    : status === "failed"
      ? { status, code: result.code }
      : { status };
};

export async function replayTrace(
  trace: Trace,
  options: Readonly<{
    runPath?: readonly string[];
    system?: string;
    tools?: readonly Tool[];
    fork?: Fork;
    hooks?: RunHooks;
    limits?: RunLimits;
    identity?: Identity;
    signal?: AbortSignal;
    output?: z.ZodType;
  }> = {},
): Promise<ReplayResult> {
  const steps = stepsOf(trace, options.runPath);
  const started = steps.find((step) => step.type === "run_started");
  if (started?.type !== "run_started")
    throw new Error("The trace has no run at that path");
  if (started.resumed)
    throw new Error("A run resumed from a checkpoint can't be replayed");
  const end = [...steps]
    .reverse()
    .find((step) => step.type === "finished" || step.type === "suspended");
  const recorded =
    end?.type === "finished" || end?.type === "suspended"
      ? end.result
      : undefined;
  const suspended =
    recorded?.status === "awaiting_approval" ||
    recorded?.status === "reconciling";
  const interrupted =
    suspended ||
    recorded?.status === "cancelled" ||
    (recorded?.status === "failed" && recorded.code === "timeout");
  const models = modelSteps(steps);
  const firstIndex = models.findIndex((step) => !step.purpose);
  const first = models[firstIndex];
  const skipped = new Set(
    models
      .filter(
        (step, index) => index < firstIndex || (interrupted && !step.result),
      )
      .map((step) => step.seq),
  );
  const controller = new AbortController();
  let divergence: TraceDivergence | undefined;
  let ended = false as boolean;
  const answered = new Set(
    steps.flatMap((step) => (step.type === "tool" ? [step.call.id] : [])),
  );
  const waiting = new Set(
    ([...models].reverse().find((step) => step.result)?.result?.toolCalls ?? [])
      .filter((call) => !answered.has(call.id))
      .map((call) => `tool call ${call.id}`),
  );
  const onDivergence = (found: TraceDivergence) => {
    if (
      suspended
        ? waiting.has(found.path)
        : interrupted && found.seq === undefined
    )
      ended = true;
    else divergence ??= found;
    controller.abort(found);
  };
  const provider = replayProvider(
    { ...trace, steps: trace.steps.filter((step) => !skipped.has(step.seq)) },
    { ...options, onDivergence },
  );
  const result = await run({
    provider,
    tools: replayTools(trace, {
      ...options,
      strict: !options.fork,
      onDivergence,
    }),
    identity: options.identity ?? { actorId: "replay", tenantId: "replay" },
    input: started.input,
    history: recordedHistory(started, first),
    system: options.system ?? recordedSystem(first, options.output),
    signal: options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal,
    ...recordedSettings(started, steps, options.limits),
    ...(options.hooks ? { hooks: options.hooks } : {}),
    ...(options.output ? { output: options.output } : {}),
  });
  if (!divergence && !ended && !options.fork && recorded) {
    const found = firstDiff(outcome(recorded), outcome(result), "result");
    if (found)
      divergence = new TraceDivergence(
        end?.seq,
        found.path,
        found.expected,
        found.actual,
      );
  }
  return {
    result: ended && suspended ? recorded : result,
    ...(recorded ? { recorded } : {}),
    ...(divergence ? { divergence } : {}),
  };
}
