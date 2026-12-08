import { z } from "zod";
import type { Identity } from "../core/contracts.js";
import { HttpError } from "../service/contracts.js";
import { isTerminal } from "../service/terminal.js";
import {
  conversationStateSchema,
  createJobStore,
  parseTolerant,
  quarantineScope,
} from "./jobs.js";
import { conversationKey, eventKey, retiredKey } from "./conversations.js";
import { actionSchema, eraseGrants, runTree } from "./actions.js";
import { isRetryable, type recordStore } from "./records.js";
import { outboxKey } from "./outbox.js";
import { memoryKey } from "./memory.js";
import { createRunStore } from "./runs.js";
import { createOAuthStore } from "./oauth.js";
import { eraseConversationTraces, eraseTraces } from "./traces.js";
export function createRetention(records: ReturnType<typeof recordStore>) {
  const stateSchema = conversationStateSchema.pick({
    jobs: true,
    purgeRuns: true,
    retiredRuns: true,
  });
  const stateFrom = (value: unknown) =>
    parseTolerant(stateSchema, {
      jobs: [],
      ...(Array.isArray(value) || value === undefined ? {} : value),
    });
  const retiredKeys = async (identity: Identity, id: string) => {
    const keys: string[] = [];
    for (let after = ""; ;) {
      const rows = await records.scan(
        "retired",
        after,
        100,
        undefined,
        retiredKey(identity, id, ""),
      );
      for (const row of rows)
        keys.push(z.object({ key: z.string() }).parse(row.value).key);
      if (rows.length < 100) return keys;
      after = rows[rows.length - 1]?.id ?? "";
    }
  };
  const runsFrom = (
    state: z.infer<typeof stateSchema>,
    id: string,
    keys: readonly string[],
  ) => [
    ...state.purgeRuns,
    ...[
      ...state.retiredRuns,
      ...keys.map((key) => z.array(z.string()).parse(JSON.parse(key)).at(-1)),
    ].map((runId) => JSON.stringify([id, runId])),
    ...state.jobs.map((job) => JSON.stringify([id, job.id])),
  ];
  const runKey = (identity: Identity, runId: string) =>
    JSON.stringify(["run", identity.tenantId, identity.actorId, runId]);
  const runs = createRunStore(records);
  async function resolvedActions(identity: Identity, runId: string) {
    const tree = await runTree(runs, identity, runId);
    const keys = tree.actionIds.map((id) =>
      JSON.stringify(["action", identity.tenantId, identity.actorId, id]),
    );
    for (const key of keys) {
      const action = await records.read(key);
      if (action && actionSchema.parse(action.value).status === "executing")
        throw new HttpError(409, "Resolve unfinished actions before erasure");
    }
    return { keys, runIds: tree.runIds };
  }
  const listedSchema = z.object({
    id: z.string(),
    deleted: z.boolean().optional(),
    purgeRuns: z.array(z.string()).optional(),
  });
  const retention = {
    eraseActorMemory: (identity: Identity) =>
      records.remove(memoryKey(identity)),
    async eraseActor(identity: Identity) {
      const remaining: string[] = [];
      let cursor: { at: number; id: string } | undefined;
      try {
        for (;;) {
          const rows = await records.recent(
            "conversation",
            conversationKey(identity, "-"),
            cursor,
            100,
          );
          for (const { at, id, revision, value } of rows) {
            cursor = { at, id };
            const state = listedSchema.safeParse(value).data;
            if (!state) {
              await records.removeScope("quarantine", quarantineScope(id));
              await records.removeRow(id, revision);
            }
            if (!state || (state.deleted && !state.purgeRuns?.length)) continue;
            try {
              await retention.eraseConversation(identity, state.id);
            } catch (error) {
              if (
                !(error instanceof HttpError && error.status === 409) &&
                !isRetryable(error)
              )
                throw error;
              remaining.push(state.id);
            }
          }
          if (rows.length < 100) break;
        }
      } finally {
        await eraseTraces(records, identity);
        await retention.eraseActorMemory(identity);
        await createOAuthStore(records).eraseActor(identity);
      }
      return { remaining };
    },
    async eraseConversation(identity: Identity, id: string) {
      const key = conversationKey(identity, id);
      let planned = await records.read(key);
      let current: ReturnType<typeof stateFrom>;
      try {
        current = stateFrom(planned?.value);
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error;
        await createJobStore(records).repair(identity, id, error);
        planned = await records.read(key);
        current = stateFrom(planned?.value);
      }
      if (current.jobs.some((job) => !isTerminal(job.status)))
        throw new HttpError(
          409,
          "Cancel or resolve unfinished runs before erasure",
        );
      const tombstones = await retiredKeys(identity, id);
      const runIds = runsFrom(current, id, tombstones);
      for (const runId of runIds) await resolvedActions(identity, runId);
      await records.write(
        key,
        {
          identity,
          id,
          messages: [],
          jobs: [],
          deleted: true,
          purgeRuns: runIds,
        },
        planned?.revision ?? 0,
      );
      for (const runId of runIds) {
        await records.removeScope(
          "event",
          eventKey(
            identity,
            id,
            z.array(z.string()).parse(JSON.parse(runId)).at(-1) ?? "",
            0,
          ),
        );
        const tree = await resolvedActions(identity, runId);
        for (const actionKey of tree.keys) await records.remove(actionKey);
        for (const id of tree.runIds)
          await records.remove(runKey(identity, id));
      }
      for (const tombstone of tombstones) await records.remove(tombstone);
      await eraseGrants(records, identity, id);
      await eraseConversationTraces(records, identity, id);
      await records.removeScope(
        "outbox",
        outboxKey({ identity, conversationId: id, runId: "", type: "" }),
      );
      await records.removeScope(
        "quarantine",
        quarantineScope(records.rowId(key)),
      );
      await records.mutate(key, (value) => ({
        value: {
          ...z.record(z.string(), z.unknown()).parse(value),
          purgeRuns: [],
        },
        result: undefined,
      }));
    },
  };
  return retention;
}
