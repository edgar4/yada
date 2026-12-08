import type { ActionExecutor } from "../core/action.js";
import type { RunOptions } from "../core/runtime.js";
import type {
  Content,
  ProviderAdapter,
  ProviderRequest,
  ProviderResult,
  RunResult,
  Tool,
  ToolCall,
  Turn,
} from "../core/contracts.js";

export type Scenario = {
  name: string;
  input: Content;
  history?: Turn[];
  run?: Pick<RunOptions, "limits" | "maxRounds" | "maxToolCalls" | "summarize">;
  build: (provider: ProviderAdapter) => Promise<{
    tools: Tool[];
    system?: string;
    executeWrite?: ActionExecutor;
  }>;
  fake: (request: ProviderRequest, call: number) => ProviderResult;
  expect: {
    status: RunResult["status"];
    text?: string;
    calls?: { name: string; args?: Record<string, unknown> }[];
    notCalls?: { name: string; args?: Record<string, unknown> }[];
    maxRounds?: number;
    maxTokens?: number;
    maxCostMicros?: number;
    check?: (
      outcome: RunResult,
      calls: readonly ToolCall[],
    ) => string | undefined | Promise<string | undefined>;
    rubric?: string;
  };
};
