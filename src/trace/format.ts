import { readFile } from "node:fs/promises";
import { z } from "zod";
import { runResultSchema, turnSchema } from "../core/checkpoint.js";
import { contentSchema } from "../core/content.js";
import { limitsSchema } from "../core/limits.js";
import type { ToolSpec, Turn } from "../core/contracts.js";

const call = z.object({ id: z.string(), name: z.string(), args: z.unknown() });
const toolSpecSchema = z
  .object({
    name: z.string(),
    description: z.string(),
    parameters: z.record(z.string(), z.unknown()),
    native: z.enum(["computer", "browser"]).optional(),
  })
  .transform(({ native, ...spec }) => ({
    ...spec,
    ...(native ? { native } : {}),
  }));
const resultSchema = z
  .object({
    content: z.string(),
    toolCalls: z.array(call),
    finishReason: z.enum(["stop", "tool_calls", "length", "refusal", "other"]),
    usage: z
      .object({
        inputTokens: z.number(),
        outputTokens: z.number(),
        cacheReadTokens: z.number().optional(),
        cacheWriteTokens: z.number().optional(),
        serverToolCalls: z.number().optional(),
      })
      .optional(),
    providerMetadata: z
      .object({ provider: z.string(), data: z.record(z.string(), z.unknown()) })
      .optional(),
  })
  .transform(({ usage, providerMetadata, ...result }) => ({
    ...result,
    ...(usage ? { usage } : {}),
    ...(providerMetadata ? { providerMetadata } : {}),
  }));
export const traceHeaderSchema = z.object({
  format: z.literal("yada-trace"),
  version: z.literal(1),
  traceId: z.string(),
  yadaVersion: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  runId: z.string().optional(),
  conversationId: z.string().optional(),
  systemHash: z.string(),
  tools: z.array(toolSpecSchema),
  startedAt: z.number(),
});
const step = {
  seq: z.number().int().positive(),
  runPath: z.array(z.string()),
  at: z.number(),
};
export const traceStepSchema = z.discriminatedUnion("type", [
  z.object({
    ...step,
    type: z.literal("run_started"),
    provider: z.string(),
    input: contentSchema,
    resumed: z.boolean(),
    limits: limitsSchema.optional(),
    maxRounds: z.number().int().positive().optional(),
    maxToolCalls: z.number().int().positive().optional(),
    summarize: z
      .object({ keepTurns: z.number().int().positive().optional() })
      .optional(),
  }),
  z.object({
    ...step,
    type: z.literal("round"),
    round: z.number().int().positive(),
  }),
  z.object({
    ...step,
    type: z.literal("model"),
    purpose: z.literal("summary").optional(),
    request: z.object({
      system: z.string(),
      keep: z.number().int().nonnegative().optional(),
      messages: z.array(turnSchema),
      tools: z.array(z.union([z.string(), toolSpecSchema])),
    }),
    result: resultSchema.optional(),
    durationMs: z.number().nonnegative(),
  }),
  z.object({
    ...step,
    type: z.literal("tool"),
    call,
    content: z.string(),
    failed: z.boolean(),
    cause: z.string().optional(),
    error: z.object({ code: z.string(), delivery: z.string() }).optional(),
    durationMs: z.number().nonnegative(),
  }),
  z.object({
    ...step,
    type: z.literal("suspended"),
    result: z.object({
      status: z.enum(["awaiting_approval", "reconciling"]),
      approvalId: z.string(),
    }),
  }),
  z.object({
    ...step,
    type: z.literal("finished"),
    result: runResultSchema,
    cause: z.string().optional(),
  }),
]);
export type TraceHeader = z.infer<typeof traceHeaderSchema>;
export type TraceStep = z.infer<typeof traceStepSchema>;
export type TraceEntry = TraceHeader | TraceStep;
export type ResolvedModelStep = Omit<
  Extract<TraceStep, { type: "model" }>,
  "request"
> & { request: { system: string; messages: Turn[]; tools: ToolSpec[] } };
export type ResolvedStep =
  Exclude<TraceStep, { type: "model" }> | ResolvedModelStep;
export type Trace = { header: TraceHeader; steps: ResolvedStep[] };

export async function readTrace(
  source: string | readonly string[],
): Promise<Trace> {
  const lines = (
    typeof source === "string"
      ? (await readFile(source, "utf8")).split("\n")
      : source
  ).filter((line) => line.trim());
  const [first, ...rest] = lines.map((line) => JSON.parse(line) as unknown);
  const head = z
    .object({ format: z.literal("yada-trace"), version: z.literal(1) })
    .safeParse(first);
  if (!head.success) throw new Error("Not a yada-trace version 1 file");
  const header = traceHeaderSchema.parse(first);
  const specs = new Map(header.tools.map((tool) => [tool.name, tool]));
  const previous = new Map<string, Turn[]>();
  let seq = 0;
  const steps = rest.map((value): ResolvedStep => {
    const parsed = traceStepSchema.parse(value);
    if (parsed.seq <= seq)
      throw new Error(`Step ${String(parsed.seq)} is out of order`);
    seq = parsed.seq;
    if (parsed.type !== "model") return parsed;
    const { keep = 0, messages, system, tools } = parsed.request;
    const path = JSON.stringify(parsed.runPath);
    const before = previous.get(path) ?? [];
    if (keep > before.length)
      throw new Error(`Step ${String(seq)} keeps missing messages`);
    const full = [...before.slice(0, keep), ...messages];
    previous.set(path, full);
    return {
      ...parsed,
      request: {
        system,
        messages: full,
        tools: tools.map((tool) => {
          if (typeof tool !== "string") {
            specs.set(tool.name, tool);
            return tool;
          }
          const found = specs.get(tool);
          if (!found)
            throw new Error(`Step ${String(seq)} names unknown tool ${tool}`);
          return found;
        }),
      },
    };
  });
  return { header, steps };
}
