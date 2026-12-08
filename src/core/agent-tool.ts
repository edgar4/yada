import { z } from "zod";
import type {
  Content,
  Identity,
  ProviderAdapter,
  ReadTool,
  Tool,
  ToolRun,
  Turn,
} from "./contracts.js";
import { sourcesOf } from "./content.js";
import { composeHooks, type RunHooks } from "./hooks.js";
import type { RunLimits } from "./limits.js";
import { Suspended, type ActionExecutor } from "./action.js";
import { run } from "./runtime.js";
import { readTool, toolDepths } from "./tool.js";
const maxDepth = 2;
type Runner = (
  task: string,
  history: readonly Turn[] | undefined,
  identity: Identity,
  signal: AbortSignal,
  toolRun?: ToolRun,
) => Promise<Content>;
export const agentRunners = new WeakMap<Tool, Runner>();
export function agentTool(options: {
  name: string;
  description: string;
  provider: ProviderAdapter;
  tools: readonly Tool[];
  system: string;
  limits?: RunLimits;
  maxRounds?: number;
  timeoutMs?: number;
  hooks?: RunHooks;
  authorize?: (identity: Identity) => Promise<boolean>;
  executeWrite?: ActionExecutor;
}): ReadTool {
  const depth =
    1 + Math.max(0, ...options.tools.map((tool) => toolDepths.get(tool) ?? 0));
  if (depth > maxDepth) throw new Error("Sub-agents are nested too deeply");
  const runner: Runner = async (task, history, identity, signal, toolRun) => {
    const inherited = options.limits ?? toolRun?.limits;
    const remaining = toolRun?.remainingCostMicros;
    const limits =
      inherited &&
      remaining !== undefined &&
      (inherited.pricing || inherited.costPerCallMicros)
        ? {
            ...inherited,
            maxCostMicros: Math.min(
              inherited.maxCostMicros ?? remaining,
              remaining,
            ),
          }
        : inherited;
    const child = {
      provider: options.provider,
      tools: options.tools,
      identity,
      input: task,
      ...(history ? { history } : {}),
      system: options.system,
      signal,
      ...(limits ? { limits } : {}),
      ...(options.maxRounds ? { maxRounds: options.maxRounds } : {}),
      ...(options.hooks ? { hooks: options.hooks } : {}),
      ...(toolRun?.run && toolRun.callId
        ? { parent: { run: toolRun.run, callId: toolRun.callId } }
        : {}),
    };
    const nested = toolRun?.runChild;
    let messages: readonly Turn[] = [];
    let held: number | undefined;
    const { result, usage, reserved, sources } = nested
      ? await nested(child)
      : {
          result: await run({
            ...child,
            ...(options.executeWrite
              ? { executeWrite: options.executeWrite }
              : {}),
            hooks: composeHooks(options.hooks ?? {}, {
              onEvent(event) {
                if (event.type === "model_finished")
                  toolRun?.addUsage(event.usage);
                return undefined;
              },
            }),
            persist: (checkpoint) => {
              messages = checkpoint.messages;
              held = checkpoint.reservedCostMicros;
              return Promise.resolve();
            },
          }),
          usage: undefined,
          reserved: undefined,
          sources: undefined,
        };
    const suspended =
      result.status === "awaiting_approval" || result.status === "reconciling";
    if (!suspended) {
      toolRun?.addUsage(usage);
      const charged = reserved ?? held;
      if (charged) toolRun?.addReserved?.(charged);
    }
    signal.throwIfAborted();
    if (suspended) throw new Suspended(result);
    if (!nested && result.status === "completed") toolRun?.remember?.(messages);
    const cited = sources ?? sourcesOf(messages);
    if (result.status === "completed" && cited.length)
      toolRun?.addSources?.(cited);
    if (result.status === "completed")
      return cited.length
        ? `${result.text}\n\nSources:\n${cited.map((source) => `- [${source.title.replace(/[[\]]/g, "") || new URL(source.url).hostname}](${source.url})`).join("\n")}`
        : result.text;
    toolRun?.fail?.();
    return JSON.stringify({
      error: "agent_failed",
      message:
        result.status === "failed"
          ? `The sub-agent failed: ${result.code}`
          : "The sub-agent did not finish",
    });
  };
  const tool = readTool({
    name: options.name,
    description: options.description,
    input: z.strictObject({ task: z.string().min(1) }),
    timeoutMs: options.timeoutMs ?? Infinity,
    authorize: options.authorize ?? (() => Promise.resolve(true)),
    execute: ({ task }, identity, signal, toolRun) =>
      runner(task, undefined, identity, signal, toolRun),
  });
  agentRunners.set(tool, runner);
  toolDepths.set(tool, depth);
  return tool;
}
