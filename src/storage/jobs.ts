import { z } from "zod";
import type { Identity, TerminalResult, Turn } from "../core/contracts.js";
import {
  awaitedApprovalId,
  isJobStatus,
  isTerminal,
  jobInputSchema,
  jobSchema,
  eventSchema,
  maxSteering,
  quotaSnapshotSchema,
  type QuotaSnapshot,
  type JobInput,
  type SteeringInput,
  type Job,
  type RunEvent,
  HttpError,
} from "../service/contracts.js";
import {
  conversationKey,
  eventKey,
  retiredKey,
  identitySchema,
  messageSchema,
  type ConversationMessage,
  withSummary,
  type ConversationSummary,
} from "./conversations.js";
import { enqueue, type OutboxInput } from "./outbox.js";
import type { recordStore } from "./records.js";
import { withRunLease, RunLeaseError, type RunOwnership } from "./runs.js";
const storedJobSchema = jobSchema.omit({ history: true, events: true }).extend({
  events: z.array(eventSchema).default([]),
  history: jobSchema.shape.history.optional(),
  historyLength: z.number().int().nonnegative().optional(),
  quota: quotaSnapshotSchema.optional(),
});
type StoredJob = z.infer<typeof storedJobSchema>;
const eventRecordSchema = z.object({ key: z.string(), event: eventSchema });
const keptTerminalJobs = 20;
const maxLoaded = 256;
export const conversationStateSchema = z.object({
  identity: identitySchema,
  id: z.string(),
  messages: z.array(messageSchema),
  deleted: z.boolean().default(false),
  retiredRuns: z.array(z.string()).default([]),
  purgeRuns: z.array(z.string()).default([]),
  jobs: z.array(storedJobSchema),
});
type ConversationState = z.infer<typeof conversationStateSchema>;
const quarantineSchema = z.object({
  rowId: z.string(),
  revision: z.number(),
  at: z.number(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
  value: z.unknown(),
});
export type QuarantinedRecord = z.infer<typeof quarantineSchema>;
export type QuarantineReport = Readonly<{
  conversationId?: string;
  identity?: Identity;
  failed: readonly Readonly<{
    runId: string;
    profileId: string;
    quota?: QuotaSnapshot | undefined;
  }>[];
}>;
export const quarantineScope = (rowId: string) =>
  JSON.stringify(["quarantine", rowId]);
const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];
const isZodError = (error: unknown) => error instanceof z.ZodError;
export function parseTolerant<S extends z.ZodType>(
  schema: S,
  value: unknown,
): z.infer<S> {
  const first = schema.safeParse(value);
  if (first.success) return first.data;
  if (!first.error.issues.every((issue) => issue.code === "unrecognized_keys"))
    throw first.error;
  const copy: unknown = structuredClone(value);
  for (const issue of first.error.issues) {
    let node = copy;
    for (const key of issue.path)
      node = (node as Record<PropertyKey, unknown>)[key];
    for (const key of issue.keys)
      Reflect.deleteProperty(node as Record<string, unknown>, key);
  }
  return schema.parse(copy);
}
function salvageJob(raw: unknown, now: number): StoredJob | undefined {
  const parsed = storedJobSchema.safeParse(raw).data;
  if (parsed) return parsed;
  const record = z.record(z.string(), z.unknown()).safeParse(raw).data;
  const base = jobInputSchema.safeParse({
    id: record?.["id"],
    profileId: record?.["profileId"],
    input: record?.["input"],
  }).data;
  if (!record || !base) return undefined;
  const field = <T>(schema: z.ZodType<T>, key: string) =>
    schema.safeParse(record[key]).data;
  const history = field(jobSchema.shape.history, "history");
  const historyLength = field(z.number().int().nonnegative(), "historyLength");
  const outcome = field(jobSchema.shape.outcome, "outcome");
  const quota = field(quotaSnapshotSchema, "quota");
  return {
    ...base,
    createdAt: field(z.number(), "createdAt") ?? now,
    updatedAt: now,
    availableAt: 0,
    attempts: field(z.number().int().nonnegative(), "attempts") ?? 0,
    status: field(jobSchema.shape.status, "status") ?? "running",
    cancelRequested: false,
    steering: asArray(record["steering"]).flatMap((item) => {
      const steering = jobSchema.shape.steering
        .unwrap()
        .element.safeParse(item);
      return steering.success ? [steering.data] : [];
    }),
    events: asArray(record["events"]).map((item, index): RunEvent => {
      const event = eventSchema.safeParse(item).data;
      return {
        ...(event ?? { version: 1, type: "progress", at: now }),
        sequence: index + 1,
      };
    }),
    ...(history ? { history } : {}),
    ...(historyLength === undefined ? {} : { historyLength }),
    ...(outcome ? { outcome } : {}),
    ...(quota ? { quota } : {}),
  };
}
export class JobConflict extends Error {
  constructor() {
    super(
      "Conversation has an active run or request conflicts with an existing run",
    );
  }
}
export interface JobStore {
  submit(
    identity: Identity,
    conversationId: string,
    input: JobInput,
    settings?: Readonly<{ quota?: QuotaSnapshot | undefined }>,
  ): Promise<Job>;
  load(
    identity: Identity,
    conversationId: string,
    id: string,
  ): Promise<Job | undefined>;
  update(
    identity: Identity,
    conversationId: string,
    id: string,
    event: Omit<RunEvent, "version" | "sequence" | "at">,
    outcome?: TerminalResult,
    lease?: RunOwnership,
    turns?: readonly Turn[],
    summary?: ConversationSummary,
  ): Promise<Job>;
  resume(
    identity: Identity,
    conversationId: string,
    id: string,
    approvalId: string,
  ): Promise<boolean>;
  steer(
    identity: Identity,
    conversationId: string,
    id: string,
    message: SteeringInput,
  ): Promise<Job>;
  consumeSteering(
    identity: Identity,
    conversationId: string,
    id: string,
    ids: readonly string[],
    lease: RunOwnership,
  ): Promise<Job>;
  retry(
    identity: Identity,
    conversationId: string,
    id: string,
    lease?: RunOwnership,
  ): Promise<Job>;
  cancel(identity: Identity, conversationId: string, id: string): Promise<void>;
  pending(
    after?: string,
    onCorrupt?: (error: Error, report: QuarantineReport) => void,
  ): Promise<{
    cursor: string;
    jobs: {
      identity: Identity;
      conversationId: string;
      job: Job;
      quota?: QuotaSnapshot | undefined;
    }[];
  }>;
  quarantined(
    after?: string,
    limit?: number,
  ): Promise<{ records: QuarantinedRecord[]; cursor: string }>;
  discardQuarantined(rowId: string): Promise<void>;
  repair(
    identity: Identity,
    conversationId: string,
    error: Error,
  ): Promise<void>;
  prune(
    identity: Identity,
    conversationId: string,
    before: number,
  ): Promise<string[]>;
}
export function createJobStore(
  records: ReturnType<typeof recordStore>,
): JobStore {
  const stateFrom = (value: unknown, identity: Identity, id: string) =>
    parseTolerant(
      conversationStateSchema,
      value === undefined || Array.isArray(value)
        ? { identity, id, messages: value ?? [], jobs: [] }
        : value,
    );
  const jobIn = (state: ConversationState, id: string) => {
    const job = state.jobs.find((item) => item.id === id);
    if (!job) throw new HttpError(404, "Run not found");
    return job;
  };
  const view = (
    state: ConversationState,
    job: StoredJob,
    events: RunEvent[],
  ): Job => {
    const { historyLength = 0, ...rest } = job;
    delete rest.quota;
    return {
      ...rest,
      events,
      history: job.history ?? state.messages.slice(0, historyLength),
    };
  };
  const finish = <T>(
    state: ConversationState,
    result: T,
    retired: readonly string[] = [],
    unchanged = false,
    outbox?: OutboxInput,
  ) => ({
    value: state,
    result,
    active: state.jobs.some((job) => !isTerminal(job.status)),
    retired,
    unchanged,
    outbox,
  });
  const retire = (state: ConversationState, removed: readonly StoredJob[]) => {
    state.jobs = state.jobs.filter((job) => !removed.includes(job));
    return removed.map((job) => job.id);
  };
  const eventCache = new Map<string, RunEvent[]>();
  const eventsOf = async (
    reader: ReturnType<typeof recordStore>,
    identity: Identity,
    conversationId: string,
    runId: string,
    embedded: readonly RunEvent[],
  ) => {
    const scope = eventKey(identity, conversationId, runId, 0);
    const events = embedded.length
      ? [...embedded]
      : [...(eventCache.get(scope) ?? [])];
    const parse = (value: unknown) => {
      try {
        return parseTolerant(eventRecordSchema, value).event;
      } catch (error) {
        if (error instanceof z.ZodError) return undefined;
        throw error;
      }
    };
    if (!events.length) {
      const found = new Map<number, RunEvent>();
      for (let after = ""; ;) {
        const rows = await reader.scan("event", after, 500, undefined, scope);
        for (const row of rows) {
          const event = parse(row.value);
          if (event) found.set(event.sequence, event);
        }
        if (rows.length < 500) break;
        after = rows.at(-1)?.id ?? "";
      }
      for (let next = found.get(1); next; next = found.get(next.sequence + 1))
        events.push(next);
    }
    for (;;) {
      const record = await reader.read(
        eventKey(identity, conversationId, runId, events.length + 1),
      );
      if (!record) break;
      events.push(
        parse(record.value) ?? {
          version: 1,
          sequence: events.length + 1,
          type: "progress",
          at: 0,
        },
      );
    }
    if (!embedded.length) {
      eventCache.delete(scope);
      eventCache.set(scope, [...events]);
      for (const oldest of eventCache.keys()) {
        if (eventCache.size <= maxLoaded) break;
        eventCache.delete(oldest);
      }
    }
    return events;
  };
  const persistEvents = async (
    tx: ReturnType<typeof recordStore>,
    identity: Identity,
    conversationId: string,
    runId: string,
    events: readonly RunEvent[],
  ) => {
    for (const event of events) {
      const key = eventKey(identity, conversationId, runId, event.sequence);
      await tx.write(key, { key, event }, 0);
    }
  };
  const commit = async (
    tx: ReturnType<typeof recordStore>,
    identity: Identity,
    conversationId: string,
    state: ConversationState,
    retired: readonly string[],
  ) => {
    for (const job of state.jobs)
      for (const event of job.events) {
        const key = eventKey(identity, conversationId, job.id, event.sequence);
        if (!(await tx.read(key))) await tx.write(key, { key, event }, 0);
      }
    for (const runId of [...retired, ...state.retiredRuns]) {
      const tombstone = retiredKey(identity, conversationId, runId);
      if (!(await tx.read(tombstone)))
        await tx.write(tombstone, { key: tombstone }, 0);
    }
    for (const runId of retired)
      await tx.removeScope(
        "event",
        eventKey(identity, conversationId, runId, 0),
      );
    return {
      ...state,
      retiredRuns: [],
      jobs: state.jobs.map((job) => ({ ...job, events: [] })),
    };
  };
  const append = (
    job: StoredJob,
    events: RunEvent[],
    event: Omit<RunEvent, "version" | "sequence" | "at">,
  ) => {
    const previous = events.at(-1);
    const status = isJobStatus(event.type) ? event.type : undefined;
    const now = Date.now();
    const stamp = () =>
      `${job.status}:${String(Math.max(job.availableAt, now))}`;
    const before = stamp();
    if (status) {
      job.updatedAt = now;
      job.status = status;
      job.availableAt =
        event.type === "awaiting_approval"
          ? (event.expiresAt ?? now + 600_000)
          : now + (event.type === "reconciling" ? 5000 : 0);
    }
    if (
      status &&
      previous?.type === event.type &&
      previous.approvalId === event.approvalId &&
      previous.text === event.text &&
      previous.code === event.code
    )
      return before !== stamp();
    if (
      events.length >= 1000 &&
      !isTerminal(event.type) &&
      event.type !== "awaiting_approval" &&
      !(
        event.approvalId &&
        !events.some((item) => item.approvalId === event.approvalId)
      )
    )
      return before !== stamp();
    events.push(
      eventSchema.parse({
        ...event,
        version: 1,
        sequence: events.length + 1,
        at: now,
      }),
    );
    return status !== undefined;
  };
  const loaded = new Map<string, { stamp: string; job: Job | undefined }>();
  const unreported: { error: Error; report: QuarantineReport }[] = [];
  const unreadable = new Set<string>();
  const keepCopy = async (
    tx: ReturnType<typeof recordStore>,
    rowId: string,
    revision: number,
    value: unknown,
    error: Error,
  ) => {
    const key = JSON.stringify(["quarantine", rowId, String(revision)]);
    if (await tx.read(key)) return;
    await tx.write(
      key,
      {
        rowId,
        revision,
        at: Date.now(),
        issues:
          error instanceof z.ZodError
            ? error.issues.slice(0, 20).map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              }))
            : [{ path: "", message: error.message }],
        value,
      },
      0,
    );
  };
  const salvage = (raw: unknown, identity: Identity, id: string) => {
    const now = Date.now();
    const record = Array.isArray(raw)
      ? { messages: raw as unknown }
      : (z.record(z.string(), z.unknown()).safeParse(raw).data ?? {});
    const strings = (value: unknown) =>
      asArray(value).filter((item) => typeof item === "string");
    const rawJobs = asArray(record["jobs"]);
    const jobs = rawJobs.map((job) => salvageJob(job, now));
    const lost = rawJobs.flatMap((job, index) => {
      const lostId = z.object({ id: z.string() }).safeParse(job).data?.id;
      return !jobs[index] && lostId ? [lostId] : [];
    });
    const state: ConversationState = {
      identity,
      id,
      messages: asArray(record["messages"]).flatMap((item) => {
        const message = messageSchema.safeParse(item);
        return message.success ? [message.data] : [];
      }),
      deleted: record["deleted"] === true,
      retiredRuns: [...strings(record["retiredRuns"]), ...lost],
      purgeRuns: strings(record["purgeRuns"]),
      jobs: jobs.filter((job) => job !== undefined),
    };
    const failed: StoredJob[] = [];
    for (const job of state.jobs) {
      if (isTerminal(job.status)) continue;
      job.cancelRequested = true;
      job.outcome = { status: "failed", code: "corrupt_record" };
      state.messages.push(
        { role: "user", content: job.input },
        { role: "failure", code: "corrupt_record" },
      );
      failed.push(job);
    }
    return { state, failed };
  };
  const repair = (identity: Identity, id: string, error: Error) => {
    const key = conversationKey(identity, id);
    return records.transact(async (tx) => {
      const record = await tx.read(key);
      if (!record) return undefined;
      try {
        stateFrom(record.value, identity, id);
        return undefined;
      } catch (invalid) {
        if (!isZodError(invalid)) throw invalid;
      }
      await keepCopy(tx, tx.rowId(key), record.revision, record.value, error);
      const { state, failed } = salvage(record.value, identity, id);
      for (const job of failed) {
        const events = await eventsOf(tx, identity, id, job.id, job.events);
        const initial = events.length;
        append(job, events, { type: "failed", code: "corrupt_record" });
        await persistEvents(tx, identity, id, job.id, events.slice(initial));
      }
      await tx.write(
        key,
        await commit(tx, identity, id, state, []),
        record.revision,
        state.jobs.some((job) => !isTerminal(job.status)),
      );
      for (const job of failed)
        await enqueue(tx, {
          identity,
          conversationId: id,
          runId: job.id,
          type: "failed",
          ...(job.quota ? { quota: job.quota } : {}),
        });
      return {
        identity,
        conversationId: id,
        failed: failed.map((job) => ({
          runId: job.id,
          profileId: job.profileId,
          quota: job.quota,
        })),
      } satisfies QuarantineReport;
    });
  };
  const repairAndReport = async (
    identity: Identity,
    id: string,
    error: Error,
  ) => {
    const report = await repair(identity, id, error);
    if (report) unreported.push({ error, report });
  };
  const quarantine = async (
    row: Readonly<{ id: string; revision: number; value: unknown }>,
    error: Error,
  ) => {
    const owner = z
      .object({ identity: identitySchema, id: z.string().min(1) })
      .safeParse(row.value).data;
    if (
      owner &&
      records.rowId(conversationKey(owner.identity, owner.id)) === row.id
    ) {
      await repairAndReport(owner.identity, owner.id, error);
      return;
    }
    const isolated = await records.transact(async (tx) => {
      await keepCopy(tx, row.id, row.revision, row.value, error);
      return tx.deactivate(row.id, row.revision);
    });
    if (isolated) unreported.push({ error, report: { failed: [] } });
  };
  const mutateJob = <T>(
    identity: Identity,
    conversationId: string,
    id: string,
    lease: RunOwnership | undefined,
    change: (
      state: ConversationState,
      events: RunEvent[],
    ) => ReturnType<typeof finish<T>>,
  ) => {
    const key = conversationKey(identity, conversationId);
    const run = async (
      tx: ReturnType<typeof recordStore>,
      assertOwned = () => {},
    ) => {
      const conversation = await tx.read(key);
      const state = stateFrom(conversation?.value, identity, conversationId);
      const job = state.jobs.find((item) => item.id === id);
      const events = job
        ? await eventsOf(tx, identity, conversationId, id, job.events)
        : [];
      const initial = events.length;
      const next = change(state, events);
      assertOwned();
      const value = next.unchanged
        ? undefined
        : await commit(tx, identity, conversationId, state, next.retired);
      await persistEvents(
        tx,
        identity,
        conversationId,
        id,
        events.slice(initial),
      );
      if (value)
        await tx.write(key, value, conversation?.revision ?? 0, next.active);
      if (next.outbox) await enqueue(tx, next.outbox);
      return next.result;
    };
    if (!lease) return records.transact((tx) => run(tx));
    if (lease.runId !== JSON.stringify([conversationId, id]))
      return Promise.reject(new RunLeaseError());
    return withRunLease(records, identity, lease, run);
  };
  const apply: JobStore["update"] = (
    identity,
    conversationId,
    id,
    event,
    outcome,
    lease,
    turns,
    summary,
  ) =>
    mutateJob(identity, conversationId, id, lease, (state, events) => {
      const job = jobIn(state, id);
      if (isTerminal(job.status) || isTerminal(events.at(-1)?.type ?? ""))
        return finish(state, view(state, job, events), [], true);
      let retired: string[] = [];
      const changed = append(job, events, event);
      if (outcome) {
        if (outcome.status !== event.type)
          throw new Error("Outcome status mismatch");
        job.outcome = outcome;
        const added: ConversationMessage[] =
          outcome.status === "completed"
            ? turns
              ? [...turns]
              : [
                  { role: "user", content: job.input },
                  { role: "assistant", content: outcome.text, toolCalls: [] },
                ]
            : [
                { role: "user", content: job.input },
                {
                  role: "failure",
                  code:
                    outcome.status === "failed" ? outcome.code : "cancelled",
                },
              ];
        if (summary)
          for (const item of state.jobs)
            item.history ??= state.messages.slice(0, item.historyLength ?? 0);
        state.messages = [...withSummary(state.messages, summary), ...added];
        retired = retire(
          state,
          state.jobs
            .filter((item) => isTerminal(item.status))
            .slice(0, -keptTerminalJobs),
        );
      }
      return finish(
        state,
        view(state, job, events),
        retired,
        !changed && !outcome,
        changed &&
          (isTerminal(event.type) || event.type === "awaiting_approval")
          ? {
              identity,
              conversationId,
              runId: id,
              type: event.type,
              ...(event.approvalId ? { approvalId: event.approvalId } : {}),
              ...(job.quota ? { quota: job.quota } : {}),
            }
          : undefined,
      );
    });
  return {
    submit: async (identity, conversationId, input, settings) => {
      const parsed = jobInputSchema.parse(input);
      const key = conversationKey(identity, conversationId);
      const attempt = () =>
        records.transact(async (tx) => {
          const record = await tx.read(key);
          const state = stateFrom(record?.value, identity, conversationId);
          if (state.deleted) throw new HttpError(410, "Conversation erased");
          if (
            state.retiredRuns.includes(parsed.id) ||
            (await tx.read(retiredKey(identity, conversationId, parsed.id)))
          )
            throw new JobConflict();
          const existing = state.jobs.find((job) => job.id === parsed.id);
          if (existing) {
            if (
              JSON.stringify(existing.input) !== JSON.stringify(parsed.input) ||
              existing.profileId !== parsed.profileId
            )
              throw new JobConflict();
            return view(
              state,
              existing,
              await eventsOf(
                tx,
                identity,
                conversationId,
                existing.id,
                existing.events,
              ),
            );
          }
          if (state.jobs.some((job) => !isTerminal(job.status)))
            throw new JobConflict();
          const job: StoredJob = {
            ...parsed,
            availableAt: 0,
            attempts: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            status: "queued",
            cancelRequested: false,
            historyLength: state.messages.length,
            steering: [],
            events: [],
            ...(settings?.quota ? { quota: settings.quota } : {}),
          };
          const events: RunEvent[] = [];
          append(job, events, { type: "queued" });
          state.jobs.push(job);
          const value = await commit(tx, identity, conversationId, state, []);
          await persistEvents(tx, identity, conversationId, job.id, events);
          await tx.write(key, value, record?.revision ?? 0, true);
          return view(state, job, events);
        });
      return attempt().catch(async (error: unknown) => {
        if (!(error instanceof z.ZodError)) throw error;
        await repairAndReport(identity, conversationId, error);
        return attempt();
      });
    },
    async load(identity, conversationId, id) {
      const key = conversationKey(identity, conversationId);
      const read = async () => {
        const record = await records.read(key);
        if (!record) return undefined;
        const state = stateFrom(record.value, identity, conversationId);
        const job = state.jobs.find((item) => item.id === id);
        return job && view(state, job, job.events);
      };
      const cacheKey = JSON.stringify([key, id]);
      const stamp = await records.stamp(key);
      if (stamp === undefined) {
        loaded.delete(cacheKey);
        return undefined;
      }
      const hit = loaded.get(cacheKey);
      let job: Job | undefined;
      if (hit?.stamp === stamp) job = hit.job;
      else {
        job = await read().catch(async (error: unknown) => {
          if (!(error instanceof z.ZodError)) throw error;
          await repairAndReport(identity, conversationId, error);
          return read();
        });
        loaded.delete(cacheKey);
        loaded.set(cacheKey, { stamp, job: job && structuredClone(job) });
        for (const oldest of loaded.keys()) {
          if (loaded.size <= maxLoaded) break;
          loaded.delete(oldest);
        }
      }
      return (
        job && {
          ...structuredClone(job),
          events: await eventsOf(
            records,
            identity,
            conversationId,
            id,
            job.events,
          ),
        }
      );
    },
    update: apply,
    steer: (identity, conversationId, id, message) =>
      mutateJob(identity, conversationId, id, undefined, (state, events) => {
        const job = jobIn(state, id);
        const existing = job.steering.find((item) => item.id === message.id);
        if (existing) {
          if (JSON.stringify(existing.input) !== JSON.stringify(message.input))
            throw new JobConflict();
        } else {
          if (isTerminal(job.status) || job.steering.length >= maxSteering)
            throw new JobConflict();
          job.steering.push({ ...message, consumed: false });
          append(job, events, { type: "steering_received" });
        }
        return finish(state, view(state, job, events));
      }),
    consumeSteering: (identity, conversationId, id, ids, lease) =>
      mutateJob(identity, conversationId, id, lease, (state, events) => {
        const job = jobIn(state, id);
        let changed = false;
        for (const item of job.steering)
          if (ids.includes(item.id) && !item.consumed) {
            item.consumed = true;
            changed = true;
          }
        return finish(state, view(state, job, events), [], !changed);
      }),
    retry: (identity, conversationId, id, lease) =>
      mutateJob(identity, conversationId, id, lease, (state, events) => {
        const job = jobIn(state, id);
        if (!isTerminal(job.status)) {
          job.attempts += 1;
          job.availableAt =
            Date.now() +
            Math.min(2 ** job.attempts * 1000, 60_000) *
              (0.5 + Math.random() / 2);
        }
        return finish(state, view(state, job, events));
      }),
    resume: (identity, conversationId, id, approvalId) =>
      mutateJob(identity, conversationId, id, undefined, (state, events) => {
        const job = jobIn(state, id);
        const waiting =
          awaitedApprovalId({ status: job.status, events }) === approvalId;
        if (waiting) append(job, events, { type: "queued" });
        return finish(state, waiting);
      }),
    async cancel(identity, conversationId, id) {
      await mutateJob(identity, conversationId, id, undefined, (state) => {
        const job = jobIn(state, id);
        if (!isTerminal(job.status)) job.cancelRequested = true;
        return finish(state, undefined);
      });
    },
    async pending(after = "", onCorrupt) {
      const rows = await records.scanReadable("conversation", after, 100, true);
      const jobs: {
        identity: Identity;
        conversationId: string;
        job: Job;
        quota?: QuotaSnapshot | undefined;
      }[] = [];
      for (const row of rows) {
        if (row.unreadable) {
          if (!unreadable.has(row.id)) {
            unreadable.add(row.id);
            unreported.push({
              error: new Error("Conversation record cannot be decrypted"),
              report: { failed: [] },
            });
          }
          continue;
        }
        let state: ConversationState;
        try {
          state = parseTolerant(conversationStateSchema, row.value);
        } catch (error) {
          await quarantine(row, error as Error).catch(() => undefined);
          continue;
        }
        for (const job of state.jobs)
          if (
            !isTerminal(job.status) &&
            (job.availableAt <= Date.now() ||
              job.cancelRequested ||
              job.status === "awaiting_approval")
          )
            jobs.push({
              identity: state.identity,
              conversationId: state.id,
              job: view(
                state,
                job,
                await eventsOf(
                  records,
                  state.identity,
                  state.id,
                  job.id,
                  job.events,
                ),
              ),
              ...(job.quota ? { quota: job.quota } : {}),
            });
      }
      for (const { error, report } of unreported.splice(0))
        onCorrupt?.(error, report);
      return {
        cursor: rows.length < 100 ? "" : (rows.at(-1)?.id ?? ""),
        jobs,
      };
    },
    async quarantined(after = "", limit = 100) {
      const rows = await records.scan("quarantine", after, limit);
      return {
        records: rows.map((row) => quarantineSchema.parse(row.value)),
        cursor: rows.length < limit ? "" : (rows.at(-1)?.id ?? ""),
      };
    },
    discardQuarantined: (rowId) =>
      records.removeScope("quarantine", quarantineScope(rowId)),
    repair: repairAndReport,
    prune: async (identity, conversationId, before) =>
      (await records.stamp(conversationKey(identity, conversationId))) ===
      undefined
        ? []
        : mutateJob(identity, conversationId, "", undefined, (state) => {
            const removed = state.jobs.filter(
              (job) => isTerminal(job.status) && job.updatedAt < before,
            );
            return finish(
              state,
              removed.map((job) => job.id),
              retire(state, removed),
              !removed.length,
            );
          }),
  };
}
