import { z } from "zod";
import { failureCodes } from "./contracts.js";
import { contentSchema, sourceSchema } from "./content.js";
export const summaryPrefix = "[summary of earlier conversation]\n";
export const feedbackPrefix = "[output validation failed]\n";
export const backgroundPrefix = "[sub-agents still running]\n";
const call = z.object({
  id: z.string().min(1),
  name: z.string(),
  args: z.unknown(),
});
const metadata = z.object({
  provider: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export const turnSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user"), content: contentSchema }),
  z
    .object({
      role: z.literal("assistant"),
      content: z.string(),
      toolCalls: z.array(call),
      providerMetadata: metadata.optional(),
    })
    .transform(({ providerMetadata, ...rest }) => ({
      ...rest,
      ...(providerMetadata ? { providerMetadata } : {}),
    })),
  z
    .object({
      role: z.literal("tool"),
      toolCallId: z.string(),
      name: z.string(),
      content: contentSchema,
      sources: z.array(sourceSchema).optional(),
    })
    .transform(({ sources, ...rest }) => ({
      ...rest,
      ...(sources ? { sources } : {}),
    })),
]);
export const runResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    text: z.string(),
    data: z.unknown().optional(),
  }),
  z.object({
    status: z.literal("failed"),
    code: z.enum(failureCodes),
  }),
  z.object({ status: z.literal("cancelled") }),
]);
export const checkpointSchema = z.object({
  version: z.literal(1),
  messages: z.array(turnSchema),
  pending: z.array(call),
  rounds: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative().optional(),
  roundFailures: z.number().int().nonnegative().optional(),
  outputRetries: z.number().int().nonnegative().optional(),
  steered: z.array(z.string()).optional(),
  started: z.array(z.string()).optional(),
  background: z.array(z.string()).optional(),
  budgets: z.record(z.string(), z.number().int().nonnegative()).optional(),
  billed: z.array(z.string()).optional(),
  children: z
    .record(z.string(), z.object({ name: z.string(), args: z.unknown() }))
    .optional(),
  nudged: z.boolean().optional(),
  reservedCostMicros: z.number().int().nonnegative().optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cacheReadTokens: z.number().int().nonnegative().optional(),
      cacheWriteTokens: z.number().int().nonnegative().optional(),
      serverToolCalls: z.number().int().nonnegative().optional(),
    })
    .optional(),
  outcome: runResultSchema.optional(),
});
export type RunCheckpoint = z.infer<typeof checkpointSchema>;
export class CheckpointError extends Error {
  constructor() {
    super("Unable to persist run checkpoint");
  }
}
