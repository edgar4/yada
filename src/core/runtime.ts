import { z } from "zod";
import {
  compactOldest,
  limitsSchema,
  usageCostMicros,
  type RunLimits,
} from "./limits.js";
import { Suspended, type ActionExecutor } from "./action.js";
import type { AgentEvent, ModelCall, RunHooks, RunRef } from "./hooks.js";
import { abortable, Cancelled } from "./abort.js";
import {
  contentText,
  hasImages,
  mapText,
  messagesSize,
  type Source,
} from "./content.js";
import {
  InvalidArguments,
  ToolCallError,
  toolDepths,
  toolError,
  type ToolCallDelivery,
  type ToolCallErrorCode,
} from "./tool.js";
import { retryDelayMs, transient } from "./transient.js";
import { createTasks, type Tasks } from "./tasks.js";
import {
  checkpointSchema,
  CheckpointError,
  feedbackPrefix,
  backgroundPrefix,
  type RunCheckpoint,
  summaryPrefix,
} from "./checkpoint.js";
import type {
  ChildRun,
  Content,
  Identity,
  ProviderAdapter,
  ProviderRequest,
  ProviderResult,
  Tool,
  BackgroundTasks,
  ToolCall,
  ToolRun,
  TerminalResult,
  RunResult,
  Turn,
} from "./contracts.js";
const summarySystem =
  "Summarize this conversation for an assistant that will continue it. Keep the facts, decisions, tool results and open questions it still needs. Reply with the summary only.";
export type SummarizeOptions = Readonly<{
  provider?: ProviderAdapter;
  keepTurns?: number;
}>;
const startsWith = (turn: Turn, prefix: string) =>
  turn.role === "user" &&
  typeof turn.content === "string" &&
  turn.content.startsWith(prefix);
const isSummary = (turn: Turn) => startsWith(turn, summaryPrefix);
const isSynthetic = (turn: Turn) =>
  isSummary(turn) ||
  startsWith(turn, feedbackPrefix) ||
  startsWith(turn, backgroundPrefix);
const userIndexes = (messages: readonly Turn[]) =>
  messages.flatMap((turn, index) =>
    turn.role === "user" && !isSynthetic(turn) ? [index] : [],
  );
export const runTurns = (messages: readonly Turn[], steered = 0) =>
  messages.slice(userIndexes(messages).at(-(steered + 1)) ?? 0);
export type RunOptions = {
  provider: ProviderAdapter;
  tools: readonly Tool[];
  identity: Identity;
  input: Content;
  system: string;
  signal?: AbortSignal;
  history?: readonly Turn[];
  executeWrite?: ActionExecutor;
  limits?: RunLimits;
  maxRounds?: number;
  maxToolCalls?: number;
  checkpoint?: RunCheckpoint;
  drainSteering?: () => Promise<readonly { id: string; content: Content }[]>;
  persist?: (checkpoint: RunCheckpoint) => Promise<void>;
  hooks?: RunHooks;
  summarize?: SummarizeOptions;
  output?: z.ZodType;
  nest?: (call: ToolCall, child: RunOptions) => Promise<ChildRun>;
  recall?: (callId: string) => Promise<readonly Turn[] | undefined>;
  parent?: Readonly<{ run: RunRef; callId: string }>;
};
type Loop = {
  options: RunOptions;
  system: string;
  cause?: string | undefined;
  costShare?: number;
  signal: AbortSignal;
  identity: Identity;
  limits: ReturnType<typeof limitsSchema.parse>;
  maxRounds: number;
  maxToolCalls: number;
  tools: Map<string, Tool>;
  visible: Tool[];
  state: RunCheckpoint;
  tasks: Tasks;
  histories: Map<string, readonly Turn[]>;
  ids: Set<string>;
  fresh: Set<string>;
  save: () => Promise<void>;
  finish: (result: TerminalResult) => Promise<RunResult>;
  emit: (event: AgentEvent) => void;
  settle: () => Promise<void>;
};
type ToolOutcome =
  | {
      content: Content;
      failed: boolean;
      cause?: string;
      sources?: readonly Source[];
      error?: { code: ToolCallErrorCode; delivery: ToolCallDelivery };
    }
  | { stop: RunResult }
  | { terminal: TerminalResult };
const causeText = (error: unknown) =>
  error instanceof Error
    ? `${error.name}: ${error.message}`
        .replace(/\b[\w+/=.~-]{32,}\b/g, "[redacted]")
        .slice(0, 500)
    : undefined;
const hookDrainMs = 5000;
const maxEventBacklog = 256;
async function drained(queue: Promise<void>) {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    queue,
    new Promise((resolve) => {
      timer = setTimeout(resolve, hookDrainMs);
    }),
  ]);
  clearTimeout(timer);
}
export async function run(options: RunOptions): Promise<RunResult> {
  let queue: Promise<void> = Promise.resolve();
  let backlog = 0;
  const emit = (event: AgentEvent) => {
    backlog++;
    queue = queue
      .then(() => options.hooks?.onEvent?.(event, options))
      .catch(() => undefined)
      .finally(() => {
        backlog--;
      });
  };
  const settle = () =>
    backlog > maxEventBacklog ? drained(queue) : Promise.resolve();
  try {
    const result = await runLoop(options, emit, settle);
    if (
      result.status === "awaiting_approval" ||
      result.status === "reconciling"
    )
      emit({ type: "run_suspended", result });
    return result;
  } finally {
    await drained(queue);
  }
}
async function runLoop(
  options: RunOptions,
  emit: (event: AgentEvent) => void,
  settle: () => Promise<void>,
): Promise<RunResult> {
  const { provider } = options;
  const parsedLimits = limitsSchema.safeParse(options.limits ?? {});
  if (!parsedLimits.success) throw new Error("Invalid run limits");
  const limits = parsedLimits.data;
  const deadline = limits.maxDurationMs
    ? AbortSignal.timeout(limits.maxDurationMs)
    : undefined;
  const outer = options.signal ?? new AbortController().signal;
  const signal = deadline ? AbortSignal.any([outer, deadline]) : outer;
  const maxRounds = options.maxRounds ?? limits.maxRounds;
  const maxToolCalls = options.maxToolCalls ?? limits.maxToolCalls;
  if (
    !Number.isSafeInteger(maxRounds) ||
    maxRounds < 1 ||
    !Number.isSafeInteger(maxToolCalls) ||
    maxToolCalls < 1
  )
    throw new Error("Invalid run limits");
  const keepTurns = options.summarize?.keepTurns;
  if (
    keepTurns !== undefined &&
    (!Number.isSafeInteger(keepTurns) || keepTurns < 1)
  )
    throw new Error("Invalid summarize options");
  const identity = Object.freeze({ ...options.identity });
  const tools = new Map(options.tools.map((tool) => [tool.spec.name, tool]));
  if (tools.size !== options.tools.length)
    throw new Error("Duplicate tool names");
  const checkpoint = checkpointSchema.safeParse(
    options.checkpoint ?? {
      version: 1,
      messages: [
        ...(options.history ?? []),
        { role: "user", content: options.input },
      ],
      pending: [],
      rounds: 0,
      calls: 0,
    },
  );
  if (!checkpoint.success) {
    const result: TerminalResult = { status: "failed", code: "corrupt_record" };
    emit({ type: "run_finished", result });
    return result;
  }
  const state = checkpoint.data;
  const tasks = createTasks(signal);
  const save = async () => {
    try {
      await options.persist?.(structuredClone(state));
    } catch {
      throw new CheckpointError();
    }
  };
  const finish = async (result: TerminalResult): Promise<RunResult> => {
    try {
      for (const call of state.pending) {
        const unresolved = await options.executeWrite?.unresolved?.(call);
        if (unresolved) return unresolved;
      }
    } catch {
      throw new CheckpointError();
    }
    await tasks.stopAll();
    delete state.background;
    delete state.budgets;
    delete state.billed;
    delete state.children;
    delete state.nudged;
    state.outcome = result;
    await save();
    emit({
      type: "run_finished",
      result,
      ...(loop.cause &&
      result.status === "failed" &&
      result.code === "dependency_failed"
        ? { cause: loop.cause }
        : {}),
    });
    return result;
  };
  if (state.outcome) return state.outcome;
  const ids = new Set(
    state.messages.flatMap((message) =>
      message.role === "assistant"
        ? message.toolCalls.map((call) => call.id)
        : [],
    ),
  );
  const loop: Loop = {
    options,
    system: options.system,
    signal,
    identity,
    limits,
    maxRounds,
    maxToolCalls,
    tools,
    visible: [],
    state,
    tasks,
    histories: new Map(),
    ids,
    fresh: new Set(),
    save,
    finish,
    emit,
    settle,
  };
  try {
    signal.throwIfAborted();
    if (options.output)
      loop.system = `${options.system}\n\nAnswer with only JSON matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(options.output))}`;
    const allowed = await abortable(
      () => Promise.all(options.tools.map((tool) => tool.authorize(identity))),
      signal,
    );
    loop.visible = options.tools.filter((_, index) => allowed[index]);
    await relaunch(loop);
    if (loop.visible.length && !provider.capabilities.toolCalling)
      return await finish({ status: "failed", code: "unsupported" });
    for (;;) {
      if (
        !provider.capabilities.vision &&
        state.messages.some((turn) => hasImages(turn.content))
      )
        return await finish({ status: "failed", code: "unsupported" });
      const stopped = await executePending(loop);
      if (stopped) return stopped;
      if ((state.failures ?? 0) >= limits.maxFailures)
        return await finish({ status: "failed", code: "dependency_failed" });
      const unsupported = await drainSteering(loop);
      if (unsupported) return unsupported;
      const exceeded = await checkLimits(loop);
      if (exceeded) return exceeded;
      const result = await callModel(loop);
      const ended = await classify(loop, result);
      if (ended) return ended;
    }
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    if (!outer.aborted && !deadline?.aborted) loop.cause = causeText(error);
    return await finish(
      outer.aborted
        ? { status: "cancelled" }
        : deadline?.aborted
          ? { status: "failed", code: "timeout" }
          : { status: "failed", code: "dependency_failed" },
    );
  } finally {
    if (!options.nest) await tasks.stopAll();
  }
}
const knownCalls = (state: RunCheckpoint) => [
  ...state.messages.flatMap((turn) =>
    turn.role === "assistant" ? turn.toolCalls : [],
  ),
  ...Object.entries(state.children ?? {}).map(([id, value]) => ({
    id,
    ...value,
  })),
];
async function recallChild(loop: Loop, name: string, id: string) {
  const call = knownCalls(loop.state).find(
    (item) => item.id === id && item.name === name,
  );
  if (!call || (loop.tasks.has(id) && !loop.tasks.finished(id)))
    return undefined;
  const messages = loop.histories.get(id) ?? (await loop.options.recall?.(id));
  return messages ? { args: call.args, messages } : undefined;
}
async function relaunch(loop: Loop) {
  const { state, tasks } = loop;
  const calls = knownCalls(state);
  for (const id of state.background ?? []) {
    const call = calls.find((item) => item.id === id);
    if (call && !tasks.has(id)) await executeCall(loop, call);
    if (!tasks.has(id))
      tasks.start(id, call?.name ?? "", 0, () =>
        Promise.resolve(
          toolError("agent_failed", "The sub-agent could not be restarted."),
        ),
      );
  }
}
function unbill(state: RunCheckpoint, id: string) {
  const billed = state.billed?.filter((item) => item !== id);
  if (billed?.length) state.billed = billed;
  else delete state.billed;
}
function dropBudget(state: RunCheckpoint, id: string) {
  const budgets = Object.entries(state.budgets ?? {}).filter(
    ([key]) => key !== id,
  );
  if (budgets.length) state.budgets = Object.fromEntries(budgets);
  else delete state.budgets;
}
function backgroundTasks({ state, tasks }: Loop): BackgroundTasks {
  const forget = (id: string) => {
    const kept = state.background?.filter((item) => item !== id);
    if (kept?.length) state.background = kept;
    else delete state.background;
    dropBudget(state, id);
    unbill(state, id);
  };
  return {
    list: () =>
      (state.background ?? []).map((id) => ({
        id,
        label: tasks.label(id) ?? "",
        running: !tasks.finished(id),
      })),
    wait: async (ids, timeoutMs) => {
      const chosen = (ids ?? state.background ?? []).filter((id) =>
        state.background?.includes(id),
      );
      await tasks.wait(chosen, timeoutMs);
      const reports = chosen.flatMap((id) => {
        const label = tasks.label(id) ?? "";
        const content = tasks.take(id);
        if (content === undefined) return [];
        forget(id);
        return [{ id, label, content }];
      });
      return {
        reports,
        running: chosen.filter((id) => !reports.some((item) => item.id === id)),
      };
    },
    stop: (id) => {
      const known = state.background?.includes(id) ?? false;
      tasks.stop(id);
      forget(id);
      return known;
    },
  };
}
async function freshSteering(loop: Loop) {
  const { state, options } = loop;
  if (!options.drainSteering) return [];
  try {
    return (await options.drainSteering()).filter(
      (item) => !state.steered?.includes(item.id),
    );
  } catch {
    throw new CheckpointError();
  }
}
async function drainSteering(loop: Loop): Promise<RunResult | undefined> {
  const { state, options } = loop;
  const fresh = await freshSteering(loop);
  if (!fresh.length) return undefined;
  if (
    !options.provider.capabilities.vision &&
    fresh.some((item) => hasImages(item.content))
  )
    return loop.finish({ status: "failed", code: "unsupported" });
  for (const { id, content } of fresh) {
    state.messages.push({ role: "user", content });
    state.steered = [...(state.steered ?? []), id];
  }
  await loop.save();
  return undefined;
}
async function executePending(loop: Loop): Promise<RunResult | undefined> {
  const { state } = loop;
  const isRead = (call: ToolCall) => {
    const tool = loop.tools.get(call.name);
    return (
      !statefulTool(loop, call) &&
      tool?.effect !== "write" &&
      tool?.exclusive !== true
    );
  };
  const failedStateful = new Set<string>();
  while (state.pending.length) {
    const first = state.pending[0];
    if (!first) break;
    const read = isRead(first);
    const group = [first];
    for (const call of state.pending.slice(1)) {
      if (!read || !isRead(call)) break;
      group.push(call);
    }
    const stopped = await executeGroup(
      loop,
      group,
      read ? loop.limits.maxParallelTools : 1,
      failedStateful,
    );
    if (stopped) return stopped;
  }
  if (state.roundFailures !== undefined) {
    const last = state.messages
      .map((turn) => turn.role)
      .lastIndexOf("assistant");
    const turn = state.messages[last];
    const calls = turn?.role === "assistant" ? turn.toolCalls.length : 0;
    state.failures =
      state.roundFailures >= calls ? (state.failures ?? 0) + 1 : 0;
    delete state.roundFailures;
  }
  return undefined;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const statefulTool = (loop: Loop, call: ToolCall) => {
  const tool = loop.tools.get(call.name);
  return tool?.effect === "read" && tool.stateful === true;
};
function unstart(state: RunCheckpoint, id: string) {
  const started = state.started?.filter((item) => item !== id);
  if (started?.length) state.started = started;
  else delete state.started;
}
async function startCall(
  loop: Loop,
  call: ToolCall,
  failedStateful: ReadonlySet<string>,
): Promise<ToolOutcome> {
  const { state } = loop;
  if (!statefulTool(loop, call)) return executeCall(loop, call);
  if (failedStateful.has(call.name))
    return {
      failed: true,
      content: toolError(
        "not_executed",
        "Not executed: an earlier call to this tool in the same turn failed.",
      ),
    };
  if (state.started?.includes(call.id))
    return {
      failed: true,
      content: toolError(
        "interrupted",
        "The previous attempt was interrupted, so its effect is unknown. Check the current state before continuing.",
      ),
    };
  state.started = [...(state.started ?? []), call.id];
  await loop.save();
  return executeCall(loop, call);
}
async function executeGroup(
  loop: Loop,
  group: readonly ToolCall[],
  concurrency: number,
  failedStateful: Set<string>,
): Promise<RunResult | undefined> {
  const { state } = loop;
  const abort = new AbortController();
  const forward = () => {
    abort.abort(loop.signal.reason);
  };
  loop.signal.addEventListener("abort", forward);
  const inner =
    group.length > 1
      ? {
          ...loop,
          signal: abort.signal,
          costShare: Math.min(concurrency, group.length),
        }
      : loop;
  const slots = group.map(() => deferred<ToolOutcome>());
  for (const slot of slots) slot.promise.catch(() => undefined);
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < group.length; index = next++) {
      const call = group[index];
      const slot = slots[index];
      if (!call || !slot) return;
      try {
        inner.signal.throwIfAborted();
        loop.emit({ type: "tool_started", call });
        const outcome = await startCall(inner, call, failedStateful);
        if (!("content" in outcome)) {
          slot.resolve(outcome);
          continue;
        }
        const content = await shapeOutput(inner, call, outcome.content);
        slot.resolve({ ...outcome, content });
      } catch (error) {
        slot.reject(error);
      }
    }
  };
  const siblings = async () => {
    if (!loop.signal.aborted)
      await Promise.allSettled(slots.map((slot) => slot.promise));
  };
  try {
    for (let n = Math.min(concurrency, group.length); n > 0; n--) void worker();
    for (const [index, call] of group.entries()) {
      const outcome = await slots[index]?.promise.catch(
        async (error: unknown) => {
          await siblings();
          throw error;
        },
      );
      if (!outcome) break;
      loop.signal.throwIfAborted();
      if ("stop" in outcome) {
        await siblings();
        unstart(state, call.id);
        await loop.save();
        return outcome.stop;
      }
      if ("terminal" in outcome) return await loop.finish(outcome.terminal);
      const { content, failed, cause, error, sources } = outcome;
      if (failed && statefulTool(loop, call)) failedStateful.add(call.name);
      unstart(state, call.id);
      if (!state.background?.includes(call.id)) unbill(state, call.id);
      state.messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content,
        ...(sources ? { sources: [...sources] } : {}),
      });
      state.calls++;
      state.roundFailures = (state.roundFailures ?? 0) + (failed ? 1 : 0);
      if (cause) loop.cause = cause;
      state.pending.shift();
      await loop.save();
      loop.emit({
        type: "tool_finished",
        call,
        content: contentText(content),
        failed,
        ...(cause ? { cause } : {}),
        ...(error ? { error } : {}),
      });
    }
    return undefined;
  } finally {
    abort.abort();
    loop.signal.removeEventListener("abort", forward);
  }
}
async function shapeOutput(
  loop: Loop,
  call: ToolCall,
  content: Content,
): Promise<Content> {
  const hook = loop.options.hooks?.afterTool;
  if (hook)
    content = await mapText(
      content,
      async (text) => (await hook(call, text)) ?? text,
    );
  loop.signal.throwIfAborted();
  const { maxToolOutput } = loop.limits;
  content = await mapText(content, (text) =>
    text.length > maxToolOutput
      ? `${text.slice(0, maxToolOutput)}…[truncated ${String(text.length - maxToolOutput)} chars]`
      : text,
  );
  return loop.options.provider.capabilities.vision
    ? content
    : contentText(content);
}
async function executeCall(loop: Loop, call: ToolCall): Promise<ToolOutcome> {
  const { options, signal, identity } = loop;
  const { nest } = options;
  const stop = (result: TerminalResult) => ({ terminal: result });
  const tool = loop.visible.find((item) => item.spec.name === call.name);
  if (!tool && loop.tools.has(call.name) && !loop.fresh.has(call.id))
    return stop({ status: "failed", code: "tool_denied" });
  if (!tool)
    return {
      failed: true,
      content: toolError(
        "unknown_tool",
        `Tool "${call.name}" is not available`,
      ),
    };
  if (!(await abortable(() => tool.authorize(identity), signal)))
    return stop({ status: "failed", code: "tool_denied" });
  signal.throwIfAborted();
  const { executeWrite } = options;
  if (tool.effect === "write" && !executeWrite)
    return stop({ status: "failed", code: "unsupported" });
  const verdict = await options.hooks?.beforeTool?.(call, tool, options);
  if (verdict?.deny !== undefined)
    return { failed: true, content: toolError("denied", verdict.deny) };
  const timeoutMs =
    (tool.effect === "read" ? tool.timeoutMs : undefined) ??
    loop.limits.toolTimeoutMs;
  const timeout =
    timeoutMs === Infinity ? undefined : AbortSignal.timeout(timeoutMs);
  const toolSignal = timeout ? AbortSignal.any([signal, timeout]) : signal;
  const sources: Source[] = [];
  let failed = false;
  const share = loop.state.budgets?.[call.id] ?? remainingCost(loop);
  const toolRun: ToolRun = {
    callId: call.id,
    run: options,
    addUsage: (usage) => {
      addUsage(loop.state, usage);
    },
    addSources: (found) => {
      sources.push(...found);
    },
    addReserved: (micros) => {
      loop.state.reservedCostMicros =
        (loop.state.reservedCostMicros ?? 0) + micros;
    },
    maxOutput: loop.limits.maxToolOutput,
    limits: loop.limits,
    remainingCostMicros: share,
    fail: () => {
      failed = true;
    },
    ...(nest
      ? {
          runChild: async (child) => {
            const { state } = loop;
            if (share !== undefined)
              state.budgets = { ...state.budgets, [call.id]: share };
            const done = await nest(call, child).catch((error: unknown) => {
              if (!(error instanceof CheckpointError))
                dropBudget(state, call.id);
              throw error;
            });
            if (
              ["awaiting_approval", "reconciling"].includes(done.result.status)
            )
              return done;
            dropBudget(state, call.id);
            if (state.billed?.includes(call.id))
              return { ...done, usage: undefined, reserved: undefined };
            state.billed = [...(state.billed ?? []), call.id];
            return done;
          },
        }
      : {}),
    ...(executeWrite?.ask ? { ask: executeWrite.ask(call) } : {}),
    background: (label, start) => {
      const { state, tasks, limits } = loop;
      const slots = limits.maxParallelTools - tasks.running();
      if (!tasks.has(call.id)) {
        if (slots < 1 && !state.background?.includes(call.id)) return undefined;
        const free = remainingCost({ ...loop, costShare: 1 });
        const share =
          state.budgets?.[call.id] ??
          (free === undefined ? undefined : Math.floor(free / (slots + 1)));
        if (share !== undefined)
          state.budgets = { ...state.budgets, [call.id]: share };
        const child: ToolRun = {
          callId: call.id,
          run: options,
          addUsage: (usage) => {
            if (nest && state.billed?.includes(call.id)) return;
            if (nest && state.background?.includes(call.id))
              state.billed = [...(state.billed ?? []), call.id];
            addUsage(state, usage);
            if (usage && limits.pricing)
              tasks.spend(call.id, usageCostMicros(limits.pricing, usage));
          },
          addReserved: (micros) => {
            state.reservedCostMicros = (state.reservedCostMicros ?? 0) + micros;
            tasks.spend(call.id, micros);
          },
          maxOutput: toolRun.maxOutput,
          limits,
          remainingCostMicros: share,
          remember: (messages) => {
            loop.histories.set(call.id, messages);
          },
          ...(nest ? { runChild: (options) => nest(call, options) } : {}),
        };
        tasks.start(call.id, label, share ?? 0, async (taskSignal) => {
          for (let attempt = 1; ; attempt++)
            try {
              return await start(child, taskSignal);
            } catch (error) {
              if (!(error instanceof CheckpointError) || attempt >= 360)
                throw error;
              await abortable(
                () => new Promise((resolve) => setTimeout(resolve, 1000)),
                taskSignal,
              );
            }
        });
      }
      if (!state.background?.includes(call.id))
        state.background = [...(state.background ?? []), call.id];
      delete state.nudged;
      return call.id;
    },
    tasks: backgroundTasks(loop),
    remember: (messages) => {
      loop.histories.set(call.id, messages);
    },
    recall: (id) => recallChild(loop, call.name, id),
  };
  const withSources = () => (sources.length ? { sources } : {});
  try {
    if (tool.effect === "write") {
      const output = await abortable(
        async () =>
          (await executeWrite?.(tool, call, toolSignal, toolRun)) ?? "",
        toolSignal,
      );
      return typeof output === "string"
        ? { failed: false, content: output, ...withSources() }
        : { stop: output };
    }
    const content = await abortable(
      () => tool.execute(call.args, identity, toolSignal, toolRun),
      toolSignal,
    );
    return { failed, content, ...withSources() };
  } catch (error) {
    if (error instanceof Suspended) return { stop: error.suspension };
    if (error instanceof CheckpointError) throw error;
    signal.throwIfAborted();
    if (
      timeout?.aborted &&
      (error instanceof Cancelled ||
        (error instanceof Error &&
          (error.name === "AbortError" || error.name === "TimeoutError")))
    ) {
      const unresolved =
        tool.effect === "write"
          ? await executeWrite?.unresolved?.(call)
          : undefined;
      if (unresolved) return { stop: unresolved };
      return {
        failed: true,
        content: toolError("timeout", "The tool timed out"),
        cause: "TimeoutError: The tool timed out",
      };
    }
    if (tool.effect === "write") throw error;
    const cause = causeText(error);
    return {
      failed: true,
      ...(cause ? { cause } : {}),
      ...(error instanceof ToolCallError
        ? { error: { code: error.code, delivery: error.delivery } }
        : {}),
      content:
        error instanceof ToolCallError && error.code === "not_connected"
          ? toolError("account_not_connected", error.message)
          : error instanceof InvalidArguments
            ? toolError("invalid_arguments", error.message)
            : toolError("tool_failed", "The tool failed"),
    };
  }
}
async function checkLimits(loop: Loop): Promise<RunResult | undefined> {
  const { state, limits, options } = loop;
  const exceeded = () => loop.finish({ status: "failed", code: "limit" });
  if (state.rounds >= loop.maxRounds) return exceeded();
  loop.signal.throwIfAborted();
  const size = () =>
    loop.system.length +
    messagesSize(state.messages) +
    JSON.stringify(loop.visible.map((tool) => tool.spec)).length;
  let contextSize = size();
  if (contextSize > limits.maxContextChars)
    contextSize -= compactOldest(
      state.messages,
      contextSize - limits.maxContextChars,
    );
  if (contextSize > limits.maxContextChars && options.summarize) {
    const stopped = await summarize(loop);
    if (stopped) return stopped;
    contextSize = size();
  }
  if (contextSize > limits.maxContextChars) return exceeded();
  return reserveCost(loop);
}
function remainingCost({ state, limits, costShare, tasks }: Loop) {
  if (limits.maxCostMicros === undefined) return undefined;
  const spent =
    limits.pricing && state.usage
      ? usageCostMicros(limits.pricing, state.usage)
      : 0;
  return Math.max(
    0,
    Math.floor(
      (limits.maxCostMicros -
        Math.max(spent, state.reservedCostMicros ?? 0) -
        tasks.reserved()) /
        (costShare ?? 1),
    ),
  );
}
function reserveCost(loop: Loop): Promise<RunResult> | undefined {
  const { state, limits } = loop;
  const exceeded = () => loop.finish({ status: "failed", code: "limit" });
  const held = loop.tasks.reserved();
  if (limits.maxCostMicros !== undefined && limits.pricing && state.usage) {
    const spent = usageCostMicros(limits.pricing, state.usage);
    if (spent + held >= limits.maxCostMicros) return exceeded();
  }
  if (
    limits.maxCostMicros !== undefined &&
    limits.costPerCallMicros !== undefined
  ) {
    const reserved = (state.reservedCostMicros ?? 0) + limits.costPerCallMicros;
    if (reserved + held > limits.maxCostMicros) return exceeded();
    state.reservedCostMicros = reserved;
  }
  return undefined;
}
const optionalUsage = [
  "cacheReadTokens",
  "cacheWriteTokens",
  "serverToolCalls",
] as const;
export function addUsage(
  state: Pick<RunCheckpoint, "usage">,
  usage: ProviderResult["usage"],
) {
  if (!usage) return;
  const before = state.usage;
  state.usage = {
    inputTokens: (before?.inputTokens ?? 0) + usage.inputTokens,
    outputTokens: (before?.outputTokens ?? 0) + usage.outputTokens,
    ...Object.fromEntries(
      optionalUsage.flatMap((key) =>
        before?.[key] === undefined && usage[key] === undefined
          ? []
          : [[key, (before?.[key] ?? 0) + (usage[key] ?? 0)]],
      ),
    ),
  };
}
const transcriptLine = (turn: Turn) =>
  turn.role === "assistant"
    ? `assistant: ${[
        turn.content,
        ...turn.toolCalls.map(
          (call) => `[called ${call.name} ${JSON.stringify(call.args)}]`,
        ),
      ]
        .filter(Boolean)
        .join("\n")}`
    : `${turn.role === "tool" ? `tool ${turn.name}` : "user"}: ${contentText(turn.content)}`;
async function summarize(loop: Loop): Promise<RunResult | undefined> {
  const { state, options, limits } = loop;
  const users = userIndexes(state.messages);
  const split = Math.min(
    users.at(-(options.summarize?.keepTurns ?? 2)) ?? 0,
    users.at(-((state.steered?.length ?? 0) + 1)) ?? 0,
  );
  const first = state.messages[0];
  const summarized = first !== undefined && isSummary(first);
  let from = 0;
  let to = split;
  if (split < (summarized ? 2 : 1)) {
    from = (users.at(-1) ?? -1) + 1;
    to = state.messages.map((turn) => turn.role).lastIndexOf("assistant");
    if (to <= from) return undefined;
  }
  const stopped = reserveCost(loop);
  if (stopped) return stopped;
  if (loop.limits.costPerCallMicros !== undefined) await loop.save();
  const result = await modelCall(
    loop,
    {
      system: summarySystem,
      messages: [
        {
          role: "user",
          content: state.messages
            .slice(from, to)
            .map((turn) => transcriptLine(turn).slice(0, limits.maxToolOutput))
            .join("\n\n")
            .slice(-Math.floor(limits.maxContextChars * 0.75)),
        },
      ],
      tools: [],
      signal: loop.signal,
    },
    options.summarize?.provider ?? options.provider,
    { purpose: "summary" },
  );
  if (result.finishReason === "refusal")
    return loop.finish({ status: "failed", code: "refused" });
  if (result.finishReason !== "stop" || !result.content.trim())
    return loop.finish({ status: "failed", code: "invalid_response" });
  for (const call of state.messages
    .slice(from, to)
    .flatMap((turn) => (turn.role === "assistant" ? turn.toolCalls : []))) {
    const tool = loop.tools.get(call.name);
    const kept =
      state.background?.includes(call.id) ||
      loop.histories.has(call.id) ||
      (tool &&
        toolDepths.has(tool) &&
        (await options.recall?.(call.id).catch(() => {
          throw new CheckpointError();
        })));
    if (kept)
      state.children = {
        ...state.children,
        [call.id]: { name: call.name, args: call.args },
      };
  }
  state.messages.splice(from, to - from, {
    role: "user",
    content: summaryPrefix + result.content,
  });
  await loop.save();
  return undefined;
}
const maxModelRetries = 2;
async function completeWithRetry(
  provider: ProviderAdapter,
  request: ProviderRequest,
  signal: AbortSignal,
): Promise<ProviderResult> {
  for (let attempt = 0; ; attempt++)
    try {
      return await provider.complete(request);
    } catch (error) {
      await backoff(provider, error, attempt, signal);
    }
}
async function backoff(
  provider: ProviderAdapter,
  error: unknown,
  attempt: number,
  signal: AbortSignal,
) {
  if (
    provider.capabilities.retries ||
    signal.aborted ||
    attempt >= maxModelRetries ||
    !transient(error)
  )
    throw error;
  await abortable(
    () =>
      new Promise((resolve) =>
        setTimeout(resolve, retryDelayMs(error, attempt)),
      ),
    signal,
  );
}
async function* streamWithRetry(
  provider: ProviderAdapter,
  request: ProviderRequest,
  signal: AbortSignal,
): AsyncGenerator<{ delta: string }, ProviderResult> {
  for (let attempt = 0; ; attempt++) {
    let started = false;
    try {
      const chunks = provider.stream?.(request);
      if (!chunks) return await provider.complete(request);
      for (;;) {
        const next = await chunks.next();
        if (next.done) return next.value;
        started = true;
        yield next.value;
      }
    } catch (error) {
      if (started) throw error;
      await backoff(provider, error, attempt, signal);
    }
  }
}
async function modelCall(
  loop: Loop,
  request: ProviderRequest,
  provider: ProviderAdapter,
  call: ModelCall = {},
): Promise<ProviderResult> {
  const { state, signal, options } = loop;
  const { hooks } = options;
  const edited = await hooks?.beforeModel?.(request, call, options);
  if (edited) request = { ...edited, signal };
  let result: ProviderResult;
  if (!call.purpose && provider.stream && hooks?.onEvent) {
    const chunks = streamWithRetry(provider, request, signal);
    for (;;) {
      const next = await abortable(() => chunks.next(), signal);
      if (next.done) {
        result = next.value;
        break;
      }
      loop.emit({ type: "text_delta", delta: next.value.delta });
      await loop.settle();
    }
  } else
    result = await abortable(
      () => completeWithRetry(provider, request, signal),
      signal,
    );
  signal.throwIfAborted();
  addUsage(state, result.usage);
  if (!call.purpose) await loop.save();
  await hooks?.afterModel?.(result, call, options);
  loop.emit({
    type: "model_finished",
    ...call,
    ...(result.usage ? { usage: result.usage } : {}),
    finishReason: result.finishReason,
  });
  return result;
}
async function callModel(loop: Loop): Promise<ProviderResult> {
  const { state, options } = loop;
  state.rounds++;
  await loop.save();
  loop.emit({ type: "round_started", round: state.rounds });
  return modelCall(
    loop,
    {
      system: loop.system,
      messages: structuredClone(state.messages),
      tools: loop.visible.map((tool) => tool.spec),
      signal: loop.signal,
    },
    options.provider,
  );
}
const maxOutputRetries = 2;
function parseOutput(schema: z.ZodType, text: string) {
  let json: unknown;
  try {
    json = JSON.parse(
      text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""),
    ) as unknown;
  } catch {
    return "The answer is not valid JSON.";
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { data: parsed.data }
    : parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
}
async function classify(
  loop: Loop,
  result: ProviderResult,
): Promise<RunResult | undefined> {
  const { state, ids } = loop;
  const fail = (code: Extract<TerminalResult, { status: "failed" }>["code"]) =>
    loop.finish({ status: "failed", code });
  if (result.finishReason === "refusal") return fail("refused");
  if (result.finishReason === "length" || result.finishReason === "other")
    return fail("invalid_response");
  if (!result.toolCalls.length) {
    const text =
      result.finishReason === "stop"
        ? result.content.trim()
          ? result.content
          : lastAssistantText(state.messages)
        : undefined;
    let data: unknown;
    if (text) {
      state.messages.push({
        role: "assistant",
        content: text,
        toolCalls: [],
        ...(result.providerMetadata
          ? { providerMetadata: result.providerMetadata }
          : {}),
      });
      if (loop.options.output) {
        const parsed = parseOutput(loop.options.output, text);
        if (typeof parsed === "string") {
          if (
            (state.outputRetries ?? 0) >= maxOutputRetries ||
            state.rounds >= loop.maxRounds
          )
            return fail("invalid_response");
          state.outputRetries = (state.outputRetries ?? 0) + 1;
          state.messages.push({
            role: "user",
            content: `${feedbackPrefix}${parsed}\nAnswer again with only valid JSON.`,
          });
          await loop.save();
          return undefined;
        }
        data = parsed.data;
      }
      if (state.rounds < loop.maxRounds) {
        const steered = state.steered?.length ?? 0;
        const stopped = await drainSteering(loop);
        if (stopped || (state.steered?.length ?? 0) > steered) return stopped;
        if (state.background?.length && !state.nudged) {
          state.nudged = true;
          state.messages.push({
            role: "user",
            content: `${backgroundPrefix}Sub-agents ${state.background.join(", ")} are still running or have reports you have not read. Call wait_agents to collect them, or stop_agent to cancel them, then answer.`,
          });
          await loop.save();
          return undefined;
        }
      } else {
        const count = (await freshSteering(loop)).length;
        if (count) loop.emit({ type: "steering_unconsumed", count });
      }
    }
    return loop.finish(
      text
        ? { status: "completed", text, ...(data === undefined ? {} : { data }) }
        : { status: "failed", code: "invalid_response" },
    );
  }
  if (result.finishReason !== "tool_calls") return fail("invalid_response");
  if (state.calls + result.toolCalls.length > loop.maxToolCalls)
    return fail("limit");
  const seen = new Set<string>();
  const calls: ToolCall[] = [];
  for (const call of result.toolCalls) {
    if (!call.id || seen.has(call.id)) return fail("invalid_response");
    seen.add(call.id);
    const id = ids.has(call.id)
      ? `${call.id}-r${String(state.rounds)}`
      : call.id;
    if (ids.has(id)) return fail("invalid_response");
    ids.add(id);
    loop.fresh.add(id);
    calls.push({ ...call, id });
  }
  state.messages.push({
    role: "assistant",
    content: result.content,
    toolCalls: calls,
    ...(result.providerMetadata
      ? { providerMetadata: result.providerMetadata }
      : {}),
  });
  state.pending = [...calls];
  await loop.save();
  return undefined;
}
function lastAssistantText(messages: readonly Turn[]): string | undefined {
  let used = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const turn = messages[index];
    if (turn?.role === "user") break;
    if (turn?.role === "tool") used = true;
    else if (turn?.role === "assistant" && turn.content.trim() && used)
      return turn.content;
  }
  return undefined;
}
