import OpenAI from "openai";
import type {
  ChatCompletionContentPart,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type { ReasoningEffort } from "openai/resources/shared";
import { z } from "zod";
import { contentText } from "../../core/content.js";
import { argumentsJson, imageUrlParts, withTrailingImages } from "../shared.js";
import type {
  Content,
  ProviderAdapter,
  ProviderRequest,
  ProviderResult,
  Turn,
} from "../../core/contracts.js";

export type OpenAISettings = Readonly<{
  name: string;
  model: string;
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  headers?: Record<string, string> | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  maxRetries: number;
  timeoutMs?: number | undefined;
  vision?: boolean | undefined;
  maxTokensParam?: "max_completion_tokens" | "max_tokens";
  extraBody?: Record<string, unknown>;
  effort?: ReasoningEffort | undefined;
}>;

const contentOf = (content: Content): string | ChatCompletionContentPart[] =>
  typeof content === "string" ? content : imageUrlParts(content);

function toMessage(turn: Turn, name: string): ChatCompletionMessageParam {
  switch (turn.role) {
    case "user":
      return { role: "user", content: contentOf(turn.content) };
    case "assistant":
      if (
        turn.providerMetadata &&
        (turn.providerMetadata.provider !== name ||
          turn.providerMetadata.data["api"] === "responses")
      )
        throw new Error("Provider metadata mismatch");
      return {
        role: "assistant",
        content: turn.content || (turn.toolCalls.length ? null : ""),
        ...(turn.toolCalls.length && {
          tool_calls: turn.toolCalls.map((call) => ({
            id: call.id,
            type: "function" as const,
            function: {
              name: call.name,
              arguments: argumentsJson(call.args),
            },
          })),
        }),
      };
    case "tool":
      return {
        role: "tool",
        tool_call_id: turn.toolCallId,
        content: contentText(turn.content),
      };
  }
}

const toMessages = (
  system: string,
  turns: readonly Turn[],
  name: string,
): ChatCompletionMessageParam[] => [
  { role: "system", content: system },
  ...withTrailingImages<ChatCompletionMessageParam>(
    turns,
    (turn) => toMessage(turn, name),
    (images) => ({ role: "user", content: imageUrlParts(images) }),
  ),
];

export type Completion = Readonly<{
  content: string;
  calls: readonly { id: string; name: string; arguments: string }[];
  finish: string | null | undefined;
  refused?: boolean;
  usage?:
    | {
        prompt_tokens?: number | undefined;
        completion_tokens?: number | undefined;
        prompt_tokens_details?: { cached_tokens?: number | null } | null;
      }
    | null
    | undefined;
}>;

const finishReasons: Record<string, ProviderResult["finishReason"]> = {
  stop: "stop",
  tool_calls: "tool_calls",
  function_call: "tool_calls",
  length: "length",
  content_filter: "refusal",
};

const toolArgs = z.record(z.string(), z.unknown());

export function toResult(completion: Completion): ProviderResult {
  const length = completion.finish === "length";
  const toolCalls = (length ? [] : completion.calls).map((call) => {
    if (!call.id || !call.name) throw new Error("Invalid model tool calls");
    const args = toolArgs.safeParse(
      call.arguments.trim() ? safeJson(call.arguments) : {},
    );
    return {
      id: call.id,
      name: call.name,
      args: args.success ? args.data : call.arguments,
    };
  });
  return {
    ...(completion.usage && {
      usage: {
        inputTokens: completion.usage.prompt_tokens ?? 0,
        outputTokens: completion.usage.completion_tokens ?? 0,
        ...(completion.usage.prompt_tokens_details?.cached_tokens && {
          cacheReadTokens: completion.usage.prompt_tokens_details.cached_tokens,
        }),
      },
    }),
    content: completion.content,
    toolCalls,
    finishReason: completion.refused
      ? "refusal"
      : toolCalls.length && completion.finish === "stop"
        ? "tool_calls"
        : (finishReasons[completion.finish ?? ""] ??
          (toolCalls.length ? "tool_calls" : "other")),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function nativeOpenAIAdapter(settings: OpenAISettings): ProviderAdapter {
  const client = new OpenAI({
    apiKey: settings.apiKey ?? "unused",
    maxRetries: settings.maxRetries,
    ...(settings.timeoutMs && { timeout: settings.timeoutMs }),
    ...(settings.baseUrl && { baseURL: settings.baseUrl }),
    ...(settings.headers && { defaultHeaders: settings.headers }),
  });
  const params = (
    request: ProviderRequest,
  ): ChatCompletionCreateParamsNonStreaming => {
    request.signal.throwIfAborted();
    return {
      model: settings.model,
      messages: toMessages(request.system, request.messages, settings.name),
      ...(request.tools.length && {
        tools: request.tools.map((tool) => ({
          type: "function" as const,
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          },
        })),
      }),
      ...(settings.maxTokens !== undefined && {
        [settings.maxTokensParam ?? "max_tokens"]: settings.maxTokens,
      }),
      ...(settings.temperature !== undefined && {
        temperature: settings.temperature,
      }),
      ...settings.extraBody,
    };
  };
  return {
    name: settings.name,
    capabilities: {
      toolCalling: true,
      vision: settings.vision ?? false,
      retries: true,
    },
    async complete(request) {
      const response = await client.chat.completions.create(params(request), {
        signal: request.signal,
      });
      request.signal.throwIfAborted();
      const choice = response.choices[0];
      if (!choice) throw new Error("Empty model response");
      return toResult({
        content: choice.message.content ?? "",
        calls: (choice.message.tool_calls ?? []).flatMap((call) =>
          call.type === "function"
            ? [
                {
                  id: call.id,
                  name: call.function.name,
                  arguments: call.function.arguments,
                },
              ]
            : [],
        ),
        finish: choice.finish_reason,
        refused: Boolean(choice.message.refusal),
        usage: response.usage,
      });
    },
    async *stream(request) {
      let content = "";
      let finish: string | null | undefined;
      let usage: Completion["usage"];
      let seen = false;
      let refused = false;
      const calls: { id: string; name: string; arguments: string }[] = [];
      const slots = new Map<number, (typeof calls)[number]>();
      const chunks = await client.chat.completions.create(
        {
          ...params(request),
          stream: true,
          stream_options: { include_usage: true },
        },
        { signal: request.signal },
      );
      for await (const chunk of chunks) {
        seen = true;
        usage = chunk.usage ?? usage;
        const choice = chunk.choices[0];
        if (!choice) continue;
        finish = choice.finish_reason ?? finish;
        refused ||= Boolean(choice.delta.refusal);
        if (choice.delta.content) {
          content += choice.delta.content;
          yield { type: "text", delta: choice.delta.content };
        }
        for (const call of choice.delta.tool_calls ?? []) {
          let current = slots.get(call.index);
          if (!current || (call.id && current.id && call.id !== current.id)) {
            current = { id: "", name: "", arguments: "" };
            calls.push(current);
            slots.set(call.index, current);
          }
          current.id ||= call.id ?? "";
          const name = call.function?.name;
          if (name && name !== current.name) current.name += name;
          current.arguments += call.function?.arguments ?? "";
        }
      }
      request.signal.throwIfAborted();
      if (!seen) throw new Error("Empty model stream");
      return toResult({
        content,
        calls,
        finish,
        refused,
        usage,
      });
    },
  };
}
