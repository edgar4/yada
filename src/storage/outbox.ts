import { randomUUID } from "node:crypto";
import { z } from "zod";
import { quotaSnapshotSchema } from "../service/contracts.js";
import { isTerminal } from "../service/terminal.js";
import { identitySchema } from "./conversations.js";
import { createQuotaStore, type QuotaStore } from "./quota.js";
import { StorageConflict, type recordStore } from "./records.js";
type Records = ReturnType<typeof recordStore>;
export const outboxSchema = z.object({
  identity: identitySchema,
  conversationId: z.string(),
  runId: z.string(),
  type: z.string(),
  approvalId: z.string().optional(),
  quota: quotaSnapshotSchema.optional(),
  accrued: z.boolean().default(true),
  tries: z.number().int().nonnegative().default(0),
  nextAt: z.number().default(0),
  lease: z.object({ token: z.string(), expiresAt: z.number() }).optional(),
});
export type OutboxEntry = z.infer<typeof outboxSchema>;
export type OutboxInput = Pick<
  OutboxEntry,
  "identity" | "conversationId" | "runId" | "type"
> &
  Partial<Pick<OutboxEntry, "approvalId" | "quota">>;
export type OutboxClaim = Readonly<{
  id: string;
  key: string;
  revision: number;
  entry: OutboxEntry;
}>;
export const outboxKey = ({
  identity,
  conversationId,
  runId,
  approvalId,
}: OutboxInput) =>
  JSON.stringify([
    "outbox",
    identity.tenantId,
    identity.actorId,
    conversationId,
    runId,
    approvalId ?? "",
  ]);
export async function enqueue(tx: Records, input: OutboxInput) {
  const key = outboxKey(input);
  if (await tx.read(key)) return;
  await tx.write(
    key,
    outboxSchema.parse({ ...input, accrued: !isTerminal(input.type) }),
    0,
  );
}
export function createOutbox(records: Records) {
  return {
    async claim(
      now: number,
      leaseMs: number,
      after = "",
    ): Promise<OutboxClaim | undefined> {
      for (;;) {
        const rows = await records.scanReadable("outbox", after, 100);
        for (const row of rows) {
          const entry = outboxSchema.safeParse(row.value).data;
          if (!entry || entry.nextAt > now) continue;
          if (entry.lease && entry.lease.expiresAt > now) continue;
          const next = {
            ...entry,
            lease: { token: randomUUID(), expiresAt: now + leaseMs },
          };
          const key = outboxKey(entry);
          try {
            const revision = await records.write(key, next, row.revision);
            return { id: row.id, key, revision, entry: next };
          } catch (error) {
            if (!(error instanceof StorageConflict)) throw error;
          }
        }
        if (rows.length < 100) return undefined;
        after = rows[rows.length - 1]?.id ?? "";
      }
    },
    accrue: (
      claim: OutboxClaim,
      settle?: (store: QuotaStore) => Promise<void>,
    ): Promise<OutboxClaim> =>
      records.transact(async (tx) => {
        const current = await tx.read(claim.key);
        const entry = outboxSchema.safeParse(current?.value).data;
        if (!current || entry?.lease?.token !== claim.entry.lease?.token)
          throw new StorageConflict();
        if (!entry) throw new StorageConflict();
        await settle?.(createQuotaStore(tx));
        const next = { ...entry, accrued: true };
        const revision = await tx.write(claim.key, next, current.revision);
        return { ...claim, revision, entry: next };
      }),
    async retry(claim: OutboxClaim, tries: number, nextAt: number) {
      await records.write(
        claim.key,
        { ...claim.entry, lease: undefined, tries, nextAt },
        claim.revision,
      );
    },
    async complete(claim: OutboxClaim) {
      await records.removeRow(claim.id, claim.revision);
    },
  };
}
export type OutboxStore = ReturnType<typeof createOutbox>;
