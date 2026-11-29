import { z } from "zod";
import type {
  Content,
  Identity,
  ReadTool,
  Tool,
  ToolRun,
} from "./contracts.js";
export const toolDepths = new WeakMap<Tool, number>();
export class InvalidArguments extends Error {}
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
  authorize: (identity: Identity) => Promise<boolean>;
  execute: (
    args: z.output<S>,
    identity: Identity,
    signal: AbortSignal,
    run?: ToolRun,
  ) => Promise<Content>;
}): ReadTool {
  return {
    effect: "read",
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.stateful ? { stateful: true } : {}),
    spec: {
      name: options.name,
      description: options.description,
      parameters: z.toJSONSchema(options.input),
    },
    authorize: options.authorize,
    execute: async (args, identity, signal, run) => {
      const parsed = options.input.safeParse(args);
      if (!parsed.success)
        throw new InvalidArguments(
          parsed.error.issues
            .map(
              (issue) =>
                `${issue.path.join(".") || "(root)"}: ${issue.message}`,
            )
            .join("; "),
        );
      return options.execute(parsed.data, identity, signal, run);
    },
  };
}
