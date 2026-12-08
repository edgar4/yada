import {
  contextWindow,
  usageCostMicros,
  type RunLimits,
} from "../core/limits.js";
import {
  modelHistory,
  summaryOf,
  type ConversationSummary,
} from "../storage/conversations.js";
import { runTree, type RememberScope } from "../storage/actions.js";
import { actionExecutor } from "./actions.js";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ProviderAdapter,
  TerminalResult,
  Tool,
  Turn,
} from "../core/contracts.js";
import { CheckpointError } from "../core/checkpoint.js";
import { sourcesOf } from "../core/content.js";
import { runDurable } from "../storage/durable-run.js";
import { runTurns, type SummarizeOptions } from "../core/runtime.js";
import { RunLeaseError, type RunOwnership } from "../storage/runs.js";
import type { YadaStorage } from "../storage/index.js";
import type { JobStore } from "../storage/jobs.js";
import {
  isTerminal,
  usageFieldsSchema,
  type Job,
  type RunEvent,
} from "./contracts.js";
import {
  resolveSetting,
  type ProfileSetting,
  type RunContext,
} from "./settings.js";
import { resumeDecided } from "./recovery.js";
import { settleRun, type QuotaOptions } from "./quota.js";
import type { QuotaStore } from "../storage/quota.js";
import type { OutboxClaim, OutboxEntry } from "../storage/outbox.js";
import { eventKey, type EventBus, type ScreenStore } from "./events.js";
import { webhookSender, type WebhookOptions } from "./webhooks.js";
import { composeHooks, type AgentEvent, type RunHooks } from "../core/hooks.js";
export type AgentProfile = Readonly<{
  provider: ProfileSetting<ProviderAdapter>;
  tools: ProfileSetting<readonly Tool[]>;
  system: string;
  limits?: ProfileSetting<RunLimits>;
  quota?: ProfileSetting<QuotaOptions>;
  hooks?: ProfileSetting<RunHooks>;
  historyChars?: number;
  historyToolChars?: number;
  approvalTtlMs?: number;
  maxRounds?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
  summarize?: SummarizeOptions;
}>;
const maxAdapters = 4096;
const reconcileWindowMs = 3_600_000;
const stopGraceMs = 30_000;
const approvalRecheckMs = 10_000;
const outboxLeaseMs = 60_000;
const maxDeliveries = 10;
const reconcilingSince = (job: Job) => {
  const marks = job.events.filter((event) => event.type === "reconciling");
  const last = marks.at(-1);
  return marks.find((event) => event.approvalId === last?.approvalId)?.at;
};
const usageEvent = (usage: unknown) => {
  const fields = usageFieldsSchema.safeParse(usage).data;
  return fields && { type: "usage" as const, ...fields };
};
const completeOnly = (provider: ProviderAdapter): ProviderAdapter => ({
  name: provider.name,
  capabilities: provider.capabilities,
  complete: (request) => provider.complete(request),
});
export type Trace = Readonly<{
  event: "run_finished" | "run_retry" | "record_quarantined" | "webhook_failed";
  status: string;
  elapsedMs: number;
  attempt?: number;
  code?: string;
  rounds?: number;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
}>;
export function createWorker(options: {
  storage: YadaStorage;
  profiles: Readonly<Record<string, AgentProfile>>;
  leaseMs?: number;
  pollMs?: number;
  concurrency?: number;
  maxAttempts?: number;
  bus?: EventBus;
  screens?: ScreenStore;
  quota?: QuotaOptions;
  rememberApprovals?: readonly RememberScope[];
  webhooks?: WebhookOptions;
  trace?: (event: Trace) => void | Promise<void>;
}) {
  const shutdown = new AbortController();
  const deliver = options.webhooks && webhookSender(options.webhooks);
  let cursor = "";
  let scanning: Promise<{ done: Promise<unknown> }> | undefined;
  let loop: Promise<void> | undefined;
  let outboxDrain: Promise<void> | undefined;
  const running = new Map<string, Promise<void>>();
  const adapters = new Map<string, ProviderAdapter>();
  const rechecks = new Map<string, number>();
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const trace = (event: Trace) => {
    void Promise.resolve()
      .then(() => options.trace?.(event))
      .catch(() => undefined);
  };
  const settleFor = async (entry: OutboxEntry) => {
    const quota = entry.quota ?? options.quota;
    if (!quota) return undefined;
    const runKey = JSON.stringify([entry.conversationId, entry.runId]);
    const run = await options.storage.runs.load(entry.identity, runKey);
    const pricing = run?.request.limits.pricing;
    const usage = run?.checkpoint?.usage;
    if ((!pricing || !usage) && quota.reserveCostMicros === undefined)
      return undefined;
    const micros =
      pricing && usage ? Math.ceil(usageCostMicros(pricing, usage)) : 0;
    return (store: QuotaStore) =>
      settleRun(store, entry.identity, quota, runKey, micros);
  };
  const dispatch = async (first: OutboxClaim) => {
    const { outbox } = options.storage;
    let claim = first;
    const tries = claim.entry.tries + 1;
    const retry = () =>
      outbox.retry(
        claim,
        tries,
        Date.now() + Math.min(1000 * 2 ** tries, 3_600_000),
      );
    if (!claim.entry.accrued) {
      try {
        claim = await outbox.accrue(claim, await settleFor(claim.entry));
      } catch {
        return retry();
      }
    }
    const { type, conversationId, runId } = claim.entry;
    const delivered =
      !deliver ||
      (await deliver({ type, conversationId, runId, status: type }, claim.id));
    if (delivered || tries >= maxDeliveries) {
      await outbox.complete(claim);
      if (!delivered)
        trace({
          event: "webhook_failed",
          status: type,
          elapsedMs: 0,
          attempt: tries,
        });
    } else await retry();
  };
  async function drain() {
    for (let after = ""; !shutdown.signal.aborted;) {
      const claim = await options.storage.outbox.claim(
        Date.now(),
        outboxLeaseMs,
        after,
      );
      if (!claim) return;
      after = claim.id;
      await dispatch(claim).catch(() => undefined);
    }
  }
  const draining = () =>
    (outboxDrain ??= drain().finally(() => {
      outboxDrain = undefined;
    }));
  async function schedule() {
    if (running.size >= concurrency) return { done: Promise.resolve() };
    const started: Promise<unknown>[] = [];
    const page = await options.storage.jobs.pending(cursor, (_, report) => {
      trace({
        event: "record_quarantined",
        status: "corrupt_record",
        elapsedMs: 0,
      });
      report.failed.forEach(() => {
        trace({
          event: "run_finished",
          status: "failed",
          code: "corrupt_record",
          elapsedMs: 0,
        });
      });
    });
    let consumed = true;
    for (const entry of page.jobs) {
      if (shutdown.signal.aborted) break;
      if (!Object.hasOwn(options.profiles, entry.job.profileId)) continue;
      const key = JSON.stringify([
        entry.identity.tenantId,
        entry.identity.actorId,
        entry.conversationId,
        entry.job.id,
      ]);
      if (
        entry.job.status === "awaiting_approval" &&
        entry.job.availableAt > Date.now()
      ) {
        const now = Date.now();
        if (now < (rechecks.get(key) ?? 0)) continue;
        if (rechecks.size > 10_000) rechecks.clear();
        rechecks.set(key, now + approvalRecheckMs);
        if (
          !(await resumeDecided(
            options.storage,
            entry.identity,
            entry.conversationId,
            entry.job,
          ).catch(() => false))
        )
          continue;
      } else rechecks.delete(key);
      if (running.has(key)) continue;
      if (running.size >= concurrency) {
        consumed = false;
        break;
      }
      const task = processJob(entry)
        .catch(() => undefined)
        .finally(() => running.delete(key));
      running.set(key, task);
      started.push(task);
    }
    if (consumed) cursor = page.cursor;
    return { done: Promise.all(started) };
  }
  async function processJob({
    identity,
    conversationId,
    job,
  }: Awaited<ReturnType<YadaStorage["jobs"]["pending"]>>["jobs"][number]) {
    const profile = options.profiles[job.profileId];
    if (!profile) return;
    const started = Date.now();
    const cancellation = new AbortController();
    const runId = JSON.stringify([conversationId, job.id]);
    const bus = options.bus;
    const busKey = eventKey(identity, conversationId, job.id);
    const runs = options.storage.runs;
    const loadJob = () =>
      options.storage.jobs.load(identity, conversationId, job.id);
    const updateJob = (
      ...args: [
        event: Parameters<JobStore["update"]>[3],
        outcome?: TerminalResult,
        lease?: RunOwnership,
        turns?: readonly Turn[],
        summary?: ConversationSummary,
      ]
    ) => options.storage.jobs.update(identity, conversationId, job.id, ...args);
    let token = "";
    const owned = (): RunOwnership | undefined =>
      token ? { runId, token } : undefined;
    let sequence = job.events.length;
    let consumed = 0;
    let tools: readonly Tool[] = [];
    let recording = Promise.resolve();
    const record = async (event: AgentEvent) => {
      if (event.type === "text_delta")
        return bus?.publish(busKey, {
          version: 1,
          sequence,
          type: "text_delta",
          at: Date.now(),
          text: event.delta,
        });
      const mapped: Omit<RunEvent, "version" | "sequence" | "at"> | undefined =
        event.type === "tool_started"
          ? tools.find((tool) => tool.spec.name === event.call.name)?.effect ===
            "write"
            ? undefined
            : { type: "tool_started", tool: event.call.name }
          : event.type === "tool_finished"
            ? {
                type: "tool_finished",
                tool: event.call.name,
                failed: event.failed,
              }
            : event.type === "model_finished" && event.usage
              ? usageEvent(event.usage)
              : undefined;
      if (!mapped) return;
      const updated = await updateJob(mapped, undefined, { runId, token });
      sequence = updated.events.length;
    };
    const executing = async () => {
      const tree = await runTree(runs, identity, runId, true);
      for (const id of tree.actionIds) {
        const action = await options.storage.actions.load(identity, id);
        if (action?.status === "executing") return true;
      }
      return false;
    };
    const checkCancellation = async () => {
      const latest = await loadJob();
      if (latest?.cancelRequested && !(await executing())) cancellation.abort();
    };
    const counters = async (): Promise<Partial<Trace>> => {
      const saved = (await runs.load(identity, runId))?.checkpoint;
      return saved
        ? {
            rounds: saved.rounds,
            toolCalls: saved.calls,
            ...(saved.usage ?? {}),
          }
        : {};
    };
    const eligible = async () => {
      const current = await loadJob();
      return (
        current &&
        !isTerminal(current.status) &&
        (current.cancelRequested || current.availableAt <= Date.now())
      );
    };
    const traceFinished = async (status: string, code?: string) => {
      trace({
        event: "run_finished",
        status,
        elapsedMs: Date.now() - started,
        attempt: job.attempts + 1,
        ...(code === undefined ? {} : { code }),
        ...(await counters()),
      });
    };
    const adapterKey = JSON.stringify([
      identity.tenantId,
      identity.actorId,
      runId,
    ]);
    const finalize = async (result: TerminalResult) => {
      const latest = await loadJob();
      const final: TerminalResult =
        result.status === "cancelled" &&
        !latest?.cancelRequested &&
        !shutdown.signal.aborted
          ? { status: "failed", code: "timeout" }
          : result;
      const checkpoint = (await runs.load(identity, runId))?.checkpoint;
      const runTurnsOf =
        checkpoint && runTurns(checkpoint.messages, checkpoint.steered?.length);
      const turns = final.status === "completed" ? runTurnsOf : undefined;
      const summary =
        checkpoint &&
        runTurnsOf &&
        summaryOf(modelHistory(job.history), checkpoint.messages, runTurnsOf);
      await updateJob(
        {
          type: final.status,
          ...(final.status === "completed"
            ? {
                text: final.text,
                ...(turns && sourcesOf(turns).length
                  ? { sources: sourcesOf(turns) }
                  : {}),
              }
            : final.status === "failed"
              ? { code: final.code }
              : {}),
        },
        final,
        owned(),
        turns,
        summary,
      );
      adapters.delete(adapterKey);
      options.screens?.delete(busKey);
      await traceFinished(
        final.status,
        final.status === "failed" ? final.code : undefined,
      );
    };
    const handleFailure = async (error: unknown) => {
      if (error instanceof RunLeaseError || shutdown.signal.aborted) return;
      const held = (await runs.load(identity, runId))?.lease;
      if (held && held.token !== token && held.expiresAt > Date.now()) return;
      const latest = await loadJob();
      if (!latest || isTerminal(latest.status)) return;
      const attempt = latest.attempts + 1;
      const exhausted =
        attempt >= (options.maxAttempts ?? 5) &&
        latest.status !== "reconciling" &&
        !(await executing().catch(() => true));
      const lease = held?.token === token && held.expiresAt > Date.now();
      if (exhausted) {
        await updateJob(
          { type: "failed", code: "retry_exhausted" },
          { status: "failed", code: "retry_exhausted" },
          lease ? owned() : undefined,
        );
        adapters.delete(adapterKey);
        options.screens?.delete(busKey);
      } else
        await options.storage.jobs.retry(
          identity,
          conversationId,
          job.id,
          lease ? owned() : undefined,
        );
      trace({
        event: exhausted ? "run_finished" : "run_retry",
        status: exhausted ? "failed" : "retryable",
        elapsedMs: Date.now() - started,
        attempt,
        ...(exhausted ? { code: "retry_exhausted" } : {}),
      });
    };
    const abandonReconciling = async (final: TerminalResult) => {
      const tree = await runTree(runs, identity, runId, true);
      for (const id of tree.actionIds)
        if (
          (await options.storage.actions.load(identity, id))?.status ===
          "executing"
        )
          await options.storage.actions.unknown(identity, id);
      await finalize(final);
    };
    try {
      const current = await loadJob();
      const since = current && reconcilingSince(current);
      const abandoned: TerminalResult | undefined =
        current?.status !== "reconciling"
          ? undefined
          : current.cancelRequested
            ? { status: "cancelled" }
            : since !== undefined && Date.now() - since >= reconcileWindowMs
              ? { status: "failed", code: "dependency_failed" }
              : undefined;
      if (abandoned) {
        await abandonReconciling(abandoned);
        return;
      }
      await checkCancellation();
      const stored = await runs.load(identity, runId);
      const context: RunContext = {
        identity,
        conversationId,
        runId: job.id,
        profileId: job.profileId,
        ...(stored ? { startedProvider: stored.request.provider } : {}),
      };
      const limits = stored
        ? stored.request.limits
        : await resolveSetting(profile.limits, context);
      let adapter = adapters.get(adapterKey);
      if (!adapter) {
        adapter = await resolveSetting(profile.provider, context);
        if (adapters.size >= maxAdapters)
          for (const oldest of adapters.keys()) {
            adapters.delete(oldest);
            break;
          }
        adapters.set(adapterKey, adapter);
      }
      const { screens } = options;
      tools = (await resolveSetting(profile.tools, context)).map((tool) =>
        screens && tool.spec.native && tool.effect === "read"
          ? {
              ...tool,
              execute: async (...args: Parameters<typeof tool.execute>) => {
                const content = await tool.execute(...args);
                const zoom =
                  (args[0] as { action?: unknown }).action === "zoom";
                const image =
                  typeof content === "string" || zoom
                    ? undefined
                    : content.filter((part) => part.type === "image").at(-1);
                if (image) screens.set(busKey, image);
                return content;
              },
            }
          : tool,
      );
      const history = profile.summarize
        ? modelHistory(job.history)
        : contextWindow(
            modelHistory(job.history),
            profile.historyChars ?? 128_000,
            profile.historyToolChars,
          );
      const hooks = await resolveSetting(profile.hooks, context);
      const result = await runDurable({
        ...profile,
        tools,
        provider: bus ? adapter : completeOnly(adapter),
        limits: limits ?? {},
        hooks: composeHooks(...(hooks ? [hooks] : []), {
          onEvent: (event) => {
            recording = recording.then(() => record(event)).catch(() => {});
            return undefined;
          },
        }),
        executeWrite: actionExecutor(
          options.storage.actions,
          identity,
          runId,
          profile.approvalTtlMs,
          undefined,
          options.rememberApprovals,
        ),
        history,
        input: job.input,
        drainSteering: async () =>
          (await loadJob())?.steering.flatMap((item) =>
            item.consumed ? [] : [{ id: item.id, content: item.input }],
          ) ?? [],
        identity,
        runId,
        profileId: job.profileId,
        onSuspend: async (result, token) => {
          await recording;
          const action =
            result.status === "awaiting_approval"
              ? await options.storage.actions.load(identity, result.approvalId)
              : undefined;
          await updateJob(
            {
              type: result.status,
              approvalId: result.approvalId,
              ...(action ? { expiresAt: action.expiresAt } : {}),
            },
            undefined,
            { runId, token },
          );
        },
        ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
        signal: AbortSignal.any([
          shutdown.signal,
          cancellation.signal,
          AbortSignal.timeout(profile.timeoutMs ?? 300_000),
        ]),
        store: {
          ...runs,
          claim: async (...args) => {
            if (args[1] !== runId) return runs.claim(...args);
            if (!(await eligible())) throw new RunLeaseError();
            const state = await runs.claim(...args);
            if (state.lease && !state.checkpoint?.outcome)
              token = state.lease.token;
            if (!(await eligible())) {
              if (state.lease && !state.checkpoint?.outcome)
                await runs.release(identity, args[1], state.lease.token);
              throw new RunLeaseError();
            }
            if (
              job.status !== "reconciling" &&
              state.lease &&
              !state.checkpoint?.outcome
            )
              await updateJob({ type: "running" }, undefined, {
                runId,
                token: state.lease.token,
              });
            return state;
          },
          save: async (...args) => {
            if (shutdown.signal.aborted) throw new CheckpointError();
            if (args[1] !== runId) return runs.save(...args);
            await runs.save(...args);
            const lease = { runId: args[1], token: args[2] };
            await updateJob({ type: "progress" }, undefined, lease);
            const steered = args[3].steered ?? [];
            if (steered.length > consumed) {
              await options.storage.jobs.consumeSteering(
                identity,
                conversationId,
                job.id,
                steered,
                lease,
              );
              consumed = steered.length;
            }
          },
          renew: async (...args) => {
            await checkCancellation().catch(() => undefined);
            await runs.renew(...args);
          },
        },
      });
      await recording;
      if ("approvalId" in result) await traceFinished(result.status);
      else await finalize(result);
    } catch (error) {
      await handleFailure(error);
    }
  }
  const scan = () =>
    (scanning ??= schedule().finally(() => {
      scanning = undefined;
    }));
  async function tick() {
    await (
      await scan()
    ).done;
    await draining();
  }
  return {
    tick,
    start() {
      if (loop) throw new Error("Worker already started");
      loop = (async () => {
        while (!shutdown.signal.aborted) {
          try {
            void draining().catch(() => undefined);
            await scan();
          } catch {
            trace({
              event: "run_retry",
              status: "storage_unavailable",
              elapsedMs: 0,
            });
          }
          try {
            await delay(options.pollMs ?? 500, undefined, {
              signal: shutdown.signal,
            });
          } catch {
            break;
          }
        }
      })();
    },
    async stop() {
      shutdown.abort();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all([
          scanning?.catch(() => undefined),
          outboxDrain?.catch(() => undefined),
          loop,
          ...running.values(),
        ]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, stopGraceMs);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
