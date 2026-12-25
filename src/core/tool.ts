import { z } from "zod";
import { Suspended } from "./action.js";
import type {
  Authorize,
  Content,
  Identity,
  ReadTool,
  Tool,
  ToolRun,
} from "./contracts.js";
export const toolDepths = new WeakMap<Tool, number>();
export class InvalidArguments extends Error {}
export class ActionRefused extends Error {
  override name = "ActionRefused";
}
export const toolError = (error: string, message: string) =>
  JSON.stringify({ error, message });
export const isToolError = (content: Content, error: string) =>
  (typeof content === "string"
    ? [content]
    : content.map((part) => (part.type === "text" ? part.text : ""))
  ).some((text) => text.startsWith(`{"error":"${error}"`));
export function parseArgs<S extends z.ZodType>(schema: S, args: unknown) {
  const parsed = schema.safeParse(args);
  if (!parsed.success)
    throw new InvalidArguments(
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}
export async function approve(message: string, run: ToolRun | undefined) {
  if (!run?.ask) return "Approval is not available in this run.";
  const answer = await run.ask({
    message,
    requestedSchema: { type: "object", properties: {} },
  });
  if ("approvalId" in answer) throw new Suspended(answer);
  return answer.action === "accept"
    ? undefined
    : "The user declined this action.";
}
export type ToolCallErrorCode =
  | "access_denied"
  | "unauthorized"
  | "not_connected"
  | "oauth_failed"
  | "session_expired"
  | "request_failed"
  | "invalid_arguments"
  | "tool_failed"
  | "invalid_output";
export type ToolCallDelivery = "not_sent" | "maybe_sent" | "received";
export class ToolCallError extends Error {
  constructor(
    message: string,
    readonly code: ToolCallErrorCode,
    readonly delivery: ToolCallDelivery,
  ) {
    super(message);
  }
}
export function readTool<S extends z.ZodType>(options: {
  name: string;
  description: string;
  input: S;
  timeoutMs?: number;
  stateful?: boolean;
  exclusive?: boolean;
  authorize: Authorize;
  execute: (
    args: z.output<S>,
    identity: Identity,
    signal: AbortSignal,
    run?: ToolRun,
  ) => Content | Promise<Content>;
}): ReadTool {
  return {
    effect: "read",
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.stateful ? { stateful: true } : {}),
    ...(options.exclusive ? { exclusive: true } : {}),
    spec: {
      name: options.name,
      description: options.description,
      parameters: z.toJSONSchema(options.input),
    },
    authorize: async (identity) => options.authorize(identity),
    execute: async (args, identity, signal, run) =>
      options.execute(parseArgs(options.input, args), identity, signal, run),
  };
}
