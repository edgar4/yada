import type { WriteTool, Suspension, Ask } from "./action.js";
import type { RunLimits } from "./limits.js";
import type { RunOptions } from "./runtime.js";
import type { RunRef } from "./hooks.js";
export type Source = Readonly<{ url: string; title: string }>;
export type ProviderMetadata = Readonly<{
  provider: string;
  data: Record<string, unknown>;
}>;
export type ContentPart =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "image";
      mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
      data: string;
    }>;
export type Content = string | ContentPart[];
export type ToolCall = Readonly<{ id: string; name: string; args: unknown }>;
export type Turn =
  | Readonly<{ role: "user"; content: Content }>
  | Readonly<{
      role: "assistant";
      content: string;
      toolCalls: readonly ToolCall[];
      providerMetadata?: ProviderMetadata;
    }>
  | Readonly<{
      role: "tool";
      toolCallId: string;
      name: string;
      content: Content;
      sources?: readonly Source[];
    }>;
export type ToolSpec = Readonly<{
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
  native?: "computer" | "browser";
}>;
export type ProviderRequest = Readonly<{
  system: string;
  messages: readonly Turn[];
  tools: readonly ToolSpec[];
  signal: AbortSignal;
}>;
export type ProviderResult = Readonly<{
  usage?: Readonly<{
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number | undefined;
    cacheWriteTokens?: number | undefined;
    serverToolCalls?: number | undefined;
  }>;
  content: string;
  toolCalls: readonly ToolCall[];
  providerMetadata?: ProviderMetadata;
  finishReason: "stop" | "tool_calls" | "length" | "refusal" | "other";
}>;
export type ProviderDelta = Readonly<{ type: "text"; delta: string }>;
export interface ProviderAdapter {
  readonly name: string;
  readonly capabilities: Readonly<{
    toolCalling: boolean;
    vision?: boolean;
    retries?: boolean;
  }>;
  complete(request: ProviderRequest): Promise<ProviderResult>;
  stream?(
    request: ProviderRequest,
  ): AsyncGenerator<ProviderDelta, ProviderResult>;
}
export type Identity = Readonly<{ actorId: string; tenantId: string }>;
export type Authorize = (identity: Identity) => boolean | Promise<boolean>;
export interface ReadTool {
  readonly spec: ToolSpec;
  readonly effect: "read";
  readonly timeoutMs?: number;
  readonly stateful?: boolean;
  readonly exclusive?: boolean;
  authorize(identity: Identity): Promise<boolean>;
  execute(
    args: unknown,
    identity: Identity,
    signal: AbortSignal,
    run?: ToolRun,
  ): Promise<Content>;
}
export type ToolRun = Readonly<{
  callId?: string;
  run?: RunRef;
  ask?: Ask;
  addUsage: (usage: ProviderResult["usage"]) => void;
  addSources?: (sources: readonly Source[]) => void;
  addReserved?: (micros: number) => void;
  maxOutput: number;
  limits?: RunLimits;
  remainingCostMicros?: number | undefined;
  fail?: () => void;
  runChild?: (options: RunOptions) => Promise<ChildRun>;
  background?: (
    label: string,
    start: (run: ToolRun, signal: AbortSignal) => Promise<Content>,
  ) => string | undefined;
  tasks?: BackgroundTasks;
  remember?: (messages: readonly Turn[]) => void;
  recall?: (
    id: string,
  ) => Promise<{ args: unknown; messages: readonly Turn[] } | undefined>;
}>;
export type BackgroundTasks = Readonly<{
  list: () => readonly { id: string; label: string; running: boolean }[];
  wait: (
    ids: readonly string[] | undefined,
    timeoutMs: number,
  ) => Promise<{
    reports: readonly { id: string; label: string; content: Content }[];
    running: readonly string[];
  }>;
  stop: (id: string) => boolean;
}>;
export type ChildRun = Readonly<{
  result: RunResult;
  usage: ProviderResult["usage"];
  reserved?: number | undefined;
  sources?: readonly Source[];
}>;
export type Tool = ReadTool | WriteTool;
export const failureCodes = [
  "limit",
  "unsupported",
  "invalid_response",
  "tool_denied",
  "dependency_failed",
  "refused",
  "timeout",
  "retry_exhausted",
  "corrupt_record",
] as const;
export type RunResult = TerminalResult | Suspension;
export type TerminalResult =
  | Readonly<{ status: "completed"; text: string; data?: unknown }>
  | Readonly<{
      status: "failed";
      code: (typeof failureCodes)[number];
    }>
  | Readonly<{ status: "cancelled" }>;
