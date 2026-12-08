import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  Identity,
  ProviderRequest,
  ProviderResult,
  Turn,
} from "../core/contracts.js";
import type { RunHooks, RunRef } from "../core/hooks.js";
import type { RunOptions } from "../core/runtime.js";
import type { TraceStore } from "../storage/traces.js";
import type { TraceEntry, TraceStep } from "./format.js";

export type TraceSink = {
  write(
    entry: TraceEntry,
    trace: Readonly<{ id: string; identity: Identity }>,
  ): Promise<void> | void;
};
export type RecordingOptions = {
  model?: string;
  runId?: string;
  conversationId?: string;
  redact?: (step: TraceStep) => TraceStep;
  onError?: (error: unknown) => void;
};
type Trace = {
  id: string;
  identity: Identity;
  seq: number;
  chain: Promise<void>;
  messages: Map<string, string[]>;
  specs: Map<string, string>;
};
type ModelCall = {
  request: ProviderRequest;
  purpose?: "summary";
  at: number;
  result?: ProviderResult;
  durationMs?: number;
};
type RunState = {
  trace: Trace;
  runPath: string[];
  current?: ModelCall;
  done: ModelCall[];
  tools: Map<string, number>;
};

let version: Promise<string> | undefined;
const yadaVersion = () =>
  (version ??= process.env.YADA_BUILD_VERSION
    ? Promise.resolve(process.env.YADA_BUILD_VERSION)
    : readFile(new URL("../../package.json", import.meta.url), "utf8")
        .then((text) => (JSON.parse(text) as { version: string }).version)
        .catch(() => "unknown"));

export function recordingHooks(
  sink: TraceSink,
  options: RecordingOptions = {},
): RunHooks {
  const runs = new WeakMap<RunRef, RunState>();
  const report = (error: unknown) =>
    Promise.resolve()
      .then(() => options.onError?.(error))
      .catch(() => undefined);
  const write = (
    trace: Trace,
    build: () => Promise<TraceEntry> | TraceEntry,
    commit?: () => void,
  ) => {
    trace.chain = trace.chain
      .then(async () => {
        await sink.write(await build(), {
          id: trace.id,
          identity: trace.identity,
        });
        commit?.();
      })
      .catch(report);
  };
  const redact = (step: TraceStep) => options.redact?.(step) ?? step;
  const record = (
    state: RunState,
    step: Record<string, unknown> & { type: TraceStep["type"] },
    at = Date.now(),
  ) => {
    const full = {
      seq: ++state.trace.seq,
      runPath: state.runPath,
      at,
      ...step,
    } as TraceStep;
    write(state.trace, () => redact(full));
  };
  const start = (ref: RunRef): RunState => {
    const known = runs.get(ref);
    if (known) return known;
    const run = ref as RunOptions;
    const parent = run.parent && runs.get(run.parent.run);
    let state: RunState;
    if (parent && run.parent)
      state = {
        trace: parent.trace,
        runPath: [...parent.runPath, run.parent.callId],
        done: [],
        tools: new Map(),
      };
    else {
      const tools = run.tools.map((tool) => tool.spec);
      const trace: Trace = {
        id: randomUUID(),
        identity: run.identity,
        seq: 0,
        chain: Promise.resolve(),
        messages: new Map(),
        specs: new Map(tools.map((spec) => [spec.name, JSON.stringify(spec)])),
      };
      const startedAt = Date.now();
      write(trace, async () => ({
        format: "yada-trace",
        version: 1,
        traceId: trace.id,
        yadaVersion: await yadaVersion(),
        provider: run.provider.name,
        ...(options.model ? { model: options.model } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.conversationId
          ? { conversationId: options.conversationId }
          : {}),
        systemHash: createHash("sha256").update(run.system).digest("hex"),
        tools,
        startedAt,
      }));
      state = { trace, runPath: [], done: [], tools: new Map() };
    }
    runs.set(ref, state);
    record(state, {
      type: "run_started",
      provider: run.provider.name,
      input: run.input,
      resumed: run.checkpoint !== undefined,
      ...(run.limits ? { limits: run.limits } : {}),
      ...(run.maxRounds ? { maxRounds: run.maxRounds } : {}),
      ...(run.maxToolCalls ? { maxToolCalls: run.maxToolCalls } : {}),
      ...(run.summarize
        ? {
            summarize: run.summarize.keepTurns
              ? { keepTurns: run.summarize.keepTurns }
              : {},
          }
        : {}),
    });
    return state;
  };
  const model = (state: RunState, call: ModelCall) => {
    const { trace } = state;
    const seq = ++trace.seq;
    const path = JSON.stringify(state.runPath);
    const messages = call.request.messages.map((turn) => JSON.stringify(turn));
    const specs = new Map<string, string>();
    write(
      trace,
      () => {
        const before = trace.messages.get(path) ?? [];
        let keep = 0;
        while (keep < before.length && before[keep] === messages[keep]) keep++;
        const tools = call.request.tools.map((spec) => {
          const json = JSON.stringify(spec);
          if (trace.specs.get(spec.name) === json) return spec.name;
          specs.set(spec.name, json);
          return spec;
        });
        return redact({
          seq,
          runPath: state.runPath,
          at: call.at,
          type: "model",
          ...(call.purpose ? { purpose: call.purpose } : {}),
          request: {
            system: call.request.system,
            ...(keep ? { keep } : {}),
            messages: call.request.messages.slice(keep),
            tools,
          },
          ...(call.result ? { result: call.result } : {}),
          durationMs: call.durationMs ?? Date.now() - call.at,
        } as TraceStep);
      },
      () => {
        trace.messages.set(path, messages);
        for (const [name, json] of specs) trace.specs.set(name, json);
      },
    );
  };
  return {
    beforeModel(request, call, ref) {
      if (ref)
        start(ref).current = {
          request,
          at: Date.now(),
          ...(call?.purpose ? { purpose: call.purpose } : {}),
        };
      return undefined;
    },
    afterModel(result, _call, ref) {
      const state = ref && runs.get(ref);
      const current = state?.current;
      if (state && current) {
        state.done.push({
          ...current,
          result,
          durationMs: Date.now() - current.at,
        });
        delete state.current;
      }
      return undefined;
    },
    beforeTool(_call, _tool, ref) {
      if (ref) start(ref);
      return undefined;
    },
    async onEvent(event, ref) {
      if (!ref) return;
      const state = start(ref);
      if (event.type === "round_started")
        record(state, { type: "round", round: event.round });
      else if (event.type === "model_finished") {
        const call = state.done.shift();
        if (call) model(state, call);
      } else if (event.type === "tool_started")
        state.tools.set(event.call.id, Date.now());
      else if (event.type === "tool_finished") {
        const at = state.tools.get(event.call.id) ?? Date.now();
        state.tools.delete(event.call.id);
        record(
          state,
          {
            type: "tool",
            call: event.call,
            content: event.content,
            failed: event.failed,
            ...(event.cause ? { cause: event.cause } : {}),
            ...(event.error ? { error: event.error } : {}),
            durationMs: Date.now() - at,
          },
          at,
        );
      } else if (
        event.type === "run_finished" ||
        event.type === "run_suspended"
      ) {
        for (const call of state.done.splice(0)) model(state, call);
        if (state.current) model(state, state.current);
        delete state.current;
        record(
          state,
          event.type === "run_finished"
            ? {
                type: "finished",
                result: event.result,
                ...(event.cause ? { cause: event.cause } : {}),
              }
            : { type: "suspended", result: event.result },
        );
        await state.trace.chain;
      }
    },
  };
}

export function fileSink(
  path: string | ((traceId: string) => string),
): TraceSink {
  const ready = new Set<string>();
  return {
    async write(entry, trace) {
      const file = typeof path === "string" ? path : path(trace.id);
      if (!ready.has(file)) {
        await mkdir(dirname(file), { recursive: true });
        ready.add(file);
      }
      await appendFile(file, JSON.stringify(entry) + "\n");
    },
  };
}

export function recordSink(store: TraceStore): TraceSink {
  return {
    write: (entry, trace) => store.append(trace.identity, trace.id, entry),
  };
}

export function redactKeys(
  keys: readonly string[],
): (step: TraceStep) => TraceStep {
  const names = new Set(keys.map((key) => key.toLowerCase()));
  const quoted = new RegExp(
    `("(?:${keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*(?:"|$)|[^,}\\]\\s]+)`,
    "gi",
  );
  const json = (text: string) => {
    try {
      return { value: JSON.parse(text) as unknown };
    } catch {
      return undefined;
    }
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const parsed = /^\s*[[{]/.test(value) ? json(value) : undefined;
      if (parsed) {
        const masked = JSON.stringify(walk(parsed.value));
        return masked === JSON.stringify(parsed.value) ? value : masked;
      }
      return keys.length ? value.replace(quoted, '$1"[redacted]"') : value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          names.has(key.toLowerCase()) ? "[redacted]" : walk(item),
        ]),
      );
    return value;
  };
  const mask = <T>(value: T) => walk(value) as T;
  const calls = <T extends { args: unknown }>(list: readonly T[]) =>
    list.map((call) => ({ ...call, args: mask(call.args) }));
  const turn = (item: Turn): Turn =>
    item.role === "assistant"
      ? {
          ...item,
          content: mask(item.content),
          toolCalls: calls(item.toolCalls),
          ...(item.providerMetadata
            ? { providerMetadata: mask(item.providerMetadata) }
            : {}),
        }
      : { ...item, content: mask(item.content) };
  return (step) => {
    if (step.type === "run_started")
      return { ...step, input: mask(step.input) };
    if (step.type === "tool")
      return {
        ...step,
        call: { ...step.call, args: mask(step.call.args) },
        content: mask(step.content),
      };
    if (step.type === "model")
      return {
        ...step,
        request: {
          ...step.request,
          messages: step.request.messages.map(
            turn,
          ) as typeof step.request.messages,
        },
        ...(step.result
          ? {
              result: {
                ...step.result,
                content: mask(step.result.content),
                toolCalls: calls(step.result.toolCalls),
                ...(step.result.providerMetadata
                  ? { providerMetadata: mask(step.result.providerMetadata) }
                  : {}),
              },
            }
          : {}),
      };
    if (step.type === "finished" && step.result.status === "completed")
      return { ...step, result: mask(step.result) };
    return step;
  };
}
