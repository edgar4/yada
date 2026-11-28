import type { ToolCallDelivery, ToolCallErrorCode } from "./tool.js";
import type { Suspension } from "./action.js";
import type {
  ProviderRequest,
  ProviderResult,
  TerminalResult,
  Tool,
  ToolCall,
} from "./contracts.js";
export type AgentEvent =
  | Readonly<{ type: "round_started"; round: number }>
  | Readonly<{ type: "text_delta"; delta: string }>
  | Readonly<{ type: "tool_started"; call: ToolCall }>
  | Readonly<{
      type: "tool_finished";
      call: ToolCall;
      content: string;
      failed: boolean;
      cause?: string;
      error?: Readonly<{ code: ToolCallErrorCode; delivery: ToolCallDelivery }>;
    }>
  | Readonly<{ type: "steering_unconsumed"; count: number }>
  | Readonly<{
      type: "model_finished";
      purpose?: "summary";
      usage?: ProviderResult["usage"];
      finishReason: ProviderResult["finishReason"];
    }>
  | Readonly<{ type: "run_finished"; result: TerminalResult; cause?: string }>
  | Readonly<{ type: "run_suspended"; result: Suspension }>;
export type ModelCall = Readonly<{ purpose?: "summary" }>;
export type RunRef = object;
export type RunHooks = Readonly<{
  beforeModel?(
    request: ProviderRequest,
    call?: ModelCall,
    run?: RunRef,
  ): Promise<ProviderRequest | undefined> | ProviderRequest | undefined;
  afterModel?(
    result: ProviderResult,
    call?: ModelCall,
    run?: RunRef,
  ): Promise<void> | undefined;
  beforeTool?(
    call: ToolCall,
    tool: Tool,
    run?: RunRef,
  ): Promise<{ deny?: string } | undefined> | { deny?: string } | undefined;
  afterTool?(
    call: ToolCall,
    content: string,
  ): Promise<string | undefined> | string | undefined;
  onEvent?(event: AgentEvent, run?: RunRef): Promise<void> | undefined;
}>;
export function composeHooks(...hooks: readonly RunHooks[]): RunHooks {
  return {
    async beforeModel(request, call, run) {
      let current = request;
      for (const hook of hooks)
        current = (await hook.beforeModel?.(current, call, run)) ?? current;
      return current === request ? undefined : current;
    },
    async afterModel(result, call, run) {
      for (const hook of hooks) await hook.afterModel?.(result, call, run);
    },
    async beforeTool(call, tool, run) {
      for (const hook of hooks) {
        const verdict = await hook.beforeTool?.(call, tool, run);
        if (verdict?.deny !== undefined) return verdict;
      }
      return undefined;
    },
    async afterTool(call, content) {
      let current = content;
      for (const hook of hooks)
        current = (await hook.afterTool?.(call, current)) ?? current;
      return current === content ? undefined : current;
    },
    async onEvent(event, run) {
      for (const hook of hooks)
        await Promise.resolve()
          .then(() => hook.onEvent?.(event, run))
          .catch(() => undefined);
    },
  };
}
