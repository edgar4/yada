import { limitsSchema } from "../core/limits.js";
import { turnSchema } from "../core/checkpoint.js";
import { run } from "../core/runtime.js";
import { RunLeaseError, subRunId, type RunStore } from "./runs.js";
import { scopedExecutor, type Suspension } from "../core/action.js";
import type { RunResult } from "../core/contracts.js";
import { CheckpointError } from "../core/checkpoint.js";
import { renewEvery } from "./renewal.js";
import { sourcesOf } from "../core/content.js";
export async function runDurable(
  options: Omit<Parameters<typeof run>[0], "checkpoint" | "persist"> & {
    runId: string;
    profileId: string;
    store: RunStore;
    leaseMs?: number;
    onSuspend?: (result: Suspension, token: string) => Promise<void>;
  },
): Promise<RunResult> {
  const {
    store,
    runId,
    profileId,
    leaseMs = 30_000,
    onSuspend,
    ...runtime
  } = options;
  const limits = limitsSchema.parse(options.limits ?? {});
  const request = {
    input: options.input,
    limits,
    history: turnSchema.array().parse(options.history ?? []),
    system: options.system,
    profileId,
    provider: options.provider.name,
    tools: options.tools
      .map((tool) =>
        JSON.stringify({
          ...tool.spec,
          ...(tool.effect === "write"
            ? { effect: tool.effect, version: tool.version }
            : {}),
        }),
      )
      .sort(),
    maxRounds: options.maxRounds ?? limits.maxRounds,
    maxToolCalls: options.maxToolCalls ?? limits.maxToolCalls,
  };
  const state = await store.claim(options.identity, runId, request, leaseMs);
  if (state.checkpoint?.outcome) return state.checkpoint.outcome;
  if (!state.lease) throw new Error("Missing run lease");
  const token = state.lease.token;
  const executeWrite =
    runtime.executeWrite?.withLease?.(token) ?? runtime.executeWrite;
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let lost: Error | undefined;
  const stopRenewing = renewEvery(
    Math.floor(leaseMs / 3),
    () => store.renew(options.identity, runId, token, leaseMs),
    (error) => {
      lost =
        error instanceof Error ? error : new Error("Run lease renewal failed");
      controller.abort();
    },
  );
  try {
    const result = await run({
      ...runtime,
      ...(executeWrite ? { executeWrite } : {}),
      nest: async (call, child) => {
        const childId = subRunId(runId, call.id);
        try {
          const result = await runDurable({
            ...child,
            runId: childId,
            profileId,
            store,
            leaseMs,
            ...(executeWrite
              ? { executeWrite: scopedExecutor(executeWrite, call.id) }
              : {}),
          });
          const checkpoint = (await store.load(options.identity, childId))
            ?.checkpoint;
          return {
            result,
            usage: checkpoint?.usage,
            reserved: checkpoint?.reservedCostMicros,
            sources: sourcesOf(checkpoint?.messages ?? []),
          };
        } catch (error) {
          if (error instanceof RunLeaseError) throw new CheckpointError();
          throw error;
        }
      },
      signal,
      recall: async (callId) => {
        const child = (
          await store.load(options.identity, subRunId(runId, callId))
        )?.checkpoint;
        return child?.outcome?.status === "completed"
          ? child.messages
          : undefined;
      },
      ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}),
      persist: async (checkpoint) => {
        if (lost) throw lost;
        await store.save(options.identity, runId, token, checkpoint, leaseMs);
      },
    });
    if (lost) throw lost;
    if (
      result.status === "awaiting_approval" ||
      result.status === "reconciling"
    ) {
      await onSuspend?.(result, token);
      await stopRenewing();
      await store.release(options.identity, runId, token);
    }
    return result;
  } finally {
    await stopRenewing();
  }
}
