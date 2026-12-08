import { z } from "zod";
import type { Identity } from "../core/contracts.js";
import type { TraceEntry } from "../trace/format.js";
import type { recordStore } from "./records.js";

export type TraceInfo = {
  id: string;
  startedAt: number;
  runId?: string;
  conversationId?: string;
};
export interface TraceStore {
  append(identity: Identity, traceId: string, entry: TraceEntry): Promise<void>;
  list(identity: Identity): Promise<TraceInfo[]>;
  read(identity: Identity, traceId: string): Promise<string[]>;
  delete(identity: Identity, traceId: string): Promise<void>;
}
const rowKey = (identity: Identity, traceId: string, index: number) =>
  JSON.stringify([
    "trace",
    identity.tenantId,
    identity.actorId,
    z.string().min(1).parse(traceId),
    String(index),
  ]);
const indexKey = (identity: Identity) =>
  JSON.stringify(["traces", identity.tenantId, identity.actorId]);
const indexSchema = z.object({
  traces: z.array(
    z
      .object({
        id: z.string(),
        startedAt: z.number(),
        runId: z.string().optional(),
        conversationId: z.string().optional(),
      })
      .transform(({ runId, conversationId, ...rest }): TraceInfo => ({
        ...rest,
        ...(runId ? { runId } : {}),
        ...(conversationId ? { conversationId } : {}),
      })),
  ),
});
type Records = ReturnType<typeof recordStore>;
const listed = async (records: Records, identity: Identity) =>
  indexSchema.parse(
    (await records.read(indexKey(identity)))?.value ?? { traces: [] },
  ).traces;
export async function eraseTraces(records: Records, identity: Identity) {
  for (const { id } of await listed(records, identity))
    await records.removeScope("trace", rowKey(identity, id, 0));
  await records.remove(indexKey(identity));
}
export async function eraseConversationTraces(
  records: Records,
  identity: Identity,
  conversationId: string,
) {
  for (;;) {
    const ids = new Set(
      (await listed(records, identity)).flatMap((trace) =>
        trace.conversationId === conversationId ? [trace.id] : [],
      ),
    );
    if (!ids.size) return;
    for (const id of ids)
      await records.removeScope("trace", rowKey(identity, id, 0));
    await records.mutate(indexKey(identity), (value) => ({
      value: {
        traces: indexSchema
          .parse(value ?? { traces: [] })
          .traces.filter((trace) => !ids.has(trace.id)),
      },
      result: undefined,
    }));
  }
}
export function createTraceStore(records: Records): TraceStore {
  const indexed = new Set<string>();
  const index = (
    identity: Identity,
    change: (traces: z.infer<typeof indexSchema>["traces"]) => typeof traces,
  ) =>
    records.mutate(indexKey(identity), (value) => ({
      value: {
        traces: change(indexSchema.parse(value ?? { traces: [] }).traces),
      },
      result: undefined,
    }));
  return {
    async append(identity, traceId, entry) {
      const key = JSON.stringify([
        identity.tenantId,
        identity.actorId,
        traceId,
      ]);
      if (!indexed.has(key)) {
        await index(identity, (traces) =>
          traces.some((trace) => trace.id === traceId)
            ? traces
            : [
                ...traces,
                "seq" in entry
                  ? { id: traceId, startedAt: entry.at }
                  : {
                      id: traceId,
                      startedAt: entry.startedAt,
                      ...(entry.runId ? { runId: entry.runId } : {}),
                      ...(entry.conversationId
                        ? { conversationId: entry.conversationId }
                        : {}),
                    },
              ],
        );
        if (indexed.size >= 10_000) indexed.clear();
        indexed.add(key);
      }
      await records.write(
        rowKey(identity, traceId, "seq" in entry ? entry.seq : 0),
        entry,
        0,
      );
    },
    list: (identity) => listed(records, identity),
    async read(identity, traceId) {
      const rows: { index: number; line: string }[] = [];
      for (let after = ""; ;) {
        const page = await records.scan(
          "trace",
          after,
          500,
          undefined,
          rowKey(identity, traceId, 0),
        );
        for (const row of page) {
          const value = row.value as { seq?: number };
          rows.push({ index: value.seq ?? 0, line: JSON.stringify(value) });
        }
        if (page.length < 500) break;
        after = page[page.length - 1]?.id ?? "";
      }
      return rows.sort((a, b) => a.index - b.index).map((row) => row.line);
    },
    async delete(identity, traceId) {
      indexed.delete(
        JSON.stringify([identity.tenantId, identity.actorId, traceId]),
      );
      await records.removeScope("trace", rowKey(identity, traceId, 0));
      await index(identity, (traces) =>
        traces.filter((trace) => trace.id !== traceId),
      );
    },
  };
}
