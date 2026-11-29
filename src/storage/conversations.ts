import { z } from "zod";
import { summaryPrefix, turnSchema } from "../core/checkpoint.js";
import type { Identity, Turn } from "../core/contracts.js";
import type { recordStore } from "./records.js";
import { isTerminal } from "../service/terminal.js";
export const identitySchema = z.strictObject({
  actorId: z.string().min(1),
  tenantId: z.string().min(1),
});
const failureSchema = z.strictObject({
  role: z.literal("failure"),
  code: z.string(),
});
const summarySchema = z.strictObject({
  role: z.literal("summary"),
  content: z.string(),
});
export const messageSchema: z.ZodType<ConversationMessage> = z.preprocess(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "role" in value &&
    value.role === "assistant" &&
    !("toolCalls" in value)
      ? { ...value, toolCalls: [] }
      : value,
  z.union([turnSchema, failureSchema, summarySchema]),
);
export type ConversationMessage =
  | Turn
  | Readonly<{ role: "failure"; code: string }>
  | Readonly<{ role: "summary"; content: string }>;
const isTurn = (message?: ConversationMessage): message is Turn =>
  message?.role !== "failure" && message?.role !== "summary";
export function modelHistory(messages: readonly ConversationMessage[]): Turn[] {
  const start = messages.map((message) => message.role).lastIndexOf("summary");
  const summary = messages[start];
  return [
    ...(summary?.role === "summary"
      ? [{ role: "user" as const, content: summary.content }]
      : []),
    ...messages.slice(start + 1).filter(isTurn),
  ];
}
export type ConversationSummary = Readonly<{ content: string; kept: number }>;
export function summaryOf(
  history: readonly Turn[],
  messages: readonly Turn[],
  turns: readonly Turn[],
): ConversationSummary | undefined {
  const first = messages[0];
  if (
    first?.role !== "user" ||
    typeof first.content !== "string" ||
    !first.content.startsWith(summaryPrefix) ||
    first.content === history[0]?.content
  )
    return undefined;
  return { content: first.content, kept: messages.length - 1 - turns.length };
}
export function withSummary(
  messages: readonly ConversationMessage[],
  summary?: ConversationSummary,
): ConversationMessage[] {
  if (!summary) return [...messages];
  let index = messages.length;
  for (let kept = 0; kept < summary.kept && index > 0;)
    if (isTurn(messages[--index])) kept++;
  return [
    ...messages.slice(0, index),
    { role: "summary", content: summary.content },
    ...messages.slice(index),
  ];
}
export type Conversation = Readonly<{
  revision: number;
  messages: readonly ConversationMessage[];
}>;
export type ConversationOverview = Readonly<{
  id: string;
  updatedAt: number;
  status?: string;
}>;
export interface ConversationQueries {
  list(
    identity: Identity,
    after?: string,
    limit?: number,
  ): Promise<{ conversations: ConversationOverview[]; next?: string }>;
  inspect(
    identity: Identity,
    id: string,
    runId?: string,
  ): Promise<{
    exists: boolean;
    erased: boolean;
    active: boolean;
    submitted: boolean;
  }>;
}
export interface ConversationStore {
  load(identity: Identity, id: string): Promise<Conversation | undefined>;
  save(
    identity: Identity,
    id: string,
    messages: readonly ConversationMessage[],
    expectedRevision: number,
  ): Promise<number>;
}
export const conversationKey = (identity: Identity, id: string) =>
  JSON.stringify([
    "conversation",
    identity.tenantId,
    identity.actorId,
    z.string().min(1).parse(id),
  ]);
export const retiredKey = (
  identity: Identity,
  conversationId: string,
  runId: string,
) =>
  JSON.stringify([
    "retired",
    identity.tenantId,
    identity.actorId,
    conversationId,
    runId,
  ]);
export const eventKey = (
  identity: Identity,
  conversationId: string,
  runId: string,
  sequence: number,
) =>
  JSON.stringify([
    "event",
    identity.tenantId,
    identity.actorId,
    conversationId,
    runId,
    String(sequence),
  ]);
export const messagesFrom = (value: unknown) =>
  z
    .array(messageSchema)
    .parse(
      Array.isArray(value)
        ? value
        : z.object({ messages: z.unknown() }).parse(value).messages,
    );
const overviewSchema = z.object({
  id: z.string(),
  identity: identitySchema,
  deleted: z.boolean().default(false),
  retiredRuns: z.array(z.string()).default([]),
  jobs: z.array(
    z.object({ id: z.string(), status: z.string(), updatedAt: z.number() }),
  ),
});
export function createConversationStore(
  records: ReturnType<typeof recordStore>,
): ConversationStore & ConversationQueries {
  return {
    async list(identity, after, limit = 50) {
      const conversations: ConversationOverview[] = [];
      const [at, ...rest] = after?.split(":") ?? [];
      let cursor =
        at === undefined ? undefined : { at: Number(at), id: rest.join(":") };
      for (;;) {
        const rows = await records.recent(
          "conversation",
          conversationKey(identity, "-"),
          cursor,
          100,
        );
        for (const row of rows) {
          cursor = { at: row.at, id: row.id };
          const state = overviewSchema.safeParse(row.value).data;
          if (!state || state.deleted) continue;
          const job = state.jobs.at(-1);
          conversations.push({
            id: state.id,
            updatedAt: job?.updatedAt ?? 0,
            ...(job ? { status: job.status } : {}),
          });
          if (conversations.length === limit)
            return { conversations, next: [row.at, row.id].join(":") };
        }
        if (rows.length < 100) return { conversations };
      }
    },
    async inspect(identity, id, runId) {
      const record = await records.read(conversationKey(identity, id));
      const state = overviewSchema.safeParse(record?.value).data;
      const runIds = [
        ...(state?.jobs.map((job) => job.id) ?? []),
        ...(state?.retiredRuns ?? []),
      ];
      return {
        exists: record !== undefined,
        erased: state?.deleted ?? false,
        active: state?.jobs.some((job) => !isTerminal(job.status)) ?? false,
        submitted:
          runId !== undefined &&
          (runIds.includes(runId) ||
            (await records.read(retiredKey(identity, id, runId))) !==
              undefined),
      };
    },
    async load(identity, id) {
      const record = await records.read(conversationKey(identity, id));
      if (
        record &&
        z.object({ deleted: z.boolean().optional() }).safeParse(record.value)
          .data?.deleted
      )
        return undefined;
      return record
        ? { revision: record.revision, messages: messagesFrom(record.value) }
        : undefined;
    },
    async save(identity, id, messages, expectedRevision) {
      z.number().int().nonnegative().parse(expectedRevision);
      const key = conversationKey(identity, id);
      const record = await records.read(key);
      if (record && !Array.isArray(record.value))
        throw new Error(
          "Service conversations must be updated through the service",
        );
      return records.write(
        key,
        z.array(messageSchema).parse(messages),
        expectedRevision,
      );
    },
  };
}
