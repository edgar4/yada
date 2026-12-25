import type Anthropic from "@anthropic-ai/sdk";
import type {
  BrowserStateBlockParam,
  ContentBlock,
  ContentBlockParam,
  ImageBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
  MessageParam,
  TextBlockParam,
  ToolUnion,
} from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { abortable } from "../../core/abort.js";
import { retryDelayMs } from "../../core/transient.js";
import type {
  ClientSettings,
  Effort,
  PromptCache,
  ServerToolSettings,
  ThinkingDisplay,
} from "../options.js";
import { browserActions } from "../../core/browser.js";
import { computerActions } from "../../core/computer.js";
import { uniqueSources } from "../../core/content.js";
import { clientOptions, objectArgs } from "../shared.js";
import type {
  Content,
  ContentPart,
  ProviderAdapter,
  ProviderDelta,
  ProviderRequest,
  ProviderResult,
  ToolSpec,
  Turn,
} from "../../core/contracts.js";

export type AnthropicSettings = ServerToolSettings &
  ClientSettings &
  Readonly<{
    apiKey: string;
    model: string;
    maxTokens: number;
    effort?: Effort | undefined;
    thinkingDisplay?: ThinkingDisplay | undefined;
    promptCache?: PromptCache | undefined;
  }>;

const blocksOf = (content: Content): (TextBlockParam | ImageBlockParam)[] =>
  (typeof content === "string"
    ? ([{ type: "text", text: content }] satisfies ContentPart[])
    : content
  ).flatMap((part): (TextBlockParam | ImageBlockParam)[] =>
    part.type === "text"
      ? part.text
        ? [{ type: "text" as const, text: part.text }]
        : []
      : [
          {
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: part.mimeType,
              data: part.data,
            },
          },
        ],
  );

const maxContinuations = 3;

const streamedTransient = (
  error: unknown,
  APIError: typeof Anthropic.APIError,
) =>
  error instanceof APIError &&
  error.status === undefined &&
  ["overloaded_error", "api_error", "rate_limit_error"].includes(
    error.type ?? "",
  );

const thinkingBlocks = z.array(
  z.discriminatedUnion("type", [
    z.looseObject({
      type: z.literal("thinking"),
      thinking: z.string(),
      signature: z.string(),
    }),
    z.looseObject({ type: z.literal("redacted_thinking"), data: z.string() }),
  ]),
);

const claude5 = /claude-(?:opus|sonnet|haiku|fable|mythos)-5(?![0-9])/;
const toolsets = {
  computer: {
    type: "computer_toolset_20260801",
    members: computerActions,
    models: claude5,
  },
  browser: {
    type: "browser_toolset_20260801",
    members: browserActions,
    models: new RegExp(`${claude5.source}|claude-opus-4-8`),
  },
} as const;
type Native = keyof typeof toolsets;
const nativeSpecs = (model: string, tools: readonly ToolSpec[]) =>
  Object.fromEntries(
    (Object.keys(toolsets) as Native[]).flatMap((name) => {
      const spec = toolsets[name].models.test(model)
        ? tools.find((tool) => tool.native === name)
        : undefined;
      return spec ? [[name, spec]] : [];
    }),
  ) as Partial<Record<Native, ToolSpec>>;
const nativeNames = (specs: Partial<Record<Native, ToolSpec>>) =>
  Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => [name, spec.name]),
  );
function nativeToolset(name: Native, spec: ToolSpec): ToolUnion {
  const offered =
    z
      .object({
        properties: z.object({
          action: z.object({ enum: z.array(z.string()) }),
        }),
      })
      .safeParse(spec.parameters).data?.properties.action.enum ?? [];
  const configs = Object.fromEntries(
    toolsets[name].members
      .filter((member) => !offered.includes(member))
      .map((member) => [member, { enabled: false }]),
  );
  return {
    type: toolsets[name].type,
    ...(Object.keys(configs).length && { configs }),
  };
}
const browserStateSchema = z.strictObject({
  type: z.literal("browser_state"),
  tabs: z.array(
    z.strictObject({
      tab_id: z.string(),
      url: z.string(),
      title: z.string(),
      active: z.boolean().optional(),
    }),
  ),
  state_changes: z
    .array(
      z.strictObject({ type: z.literal("tab_opened"), tab_id: z.string() }),
    )
    .optional(),
});
const browserState = (
  part: TextBlockParam | ImageBlockParam,
): TextBlockParam | ImageBlockParam | BrowserStateBlockParam => {
  if (part.type !== "text" || !part.text.startsWith('{"type":"browser_state"'))
    return part;
  try {
    return browserStateSchema.parse(
      JSON.parse(part.text),
    ) as BrowserStateBlockParam;
  } catch {
    return part;
  }
};

function toMessages(turns: readonly Turn[], active: readonly string[]) {
  const messages: MessageParam[] = [];
  const members = new Map<string, string>();
  const add = (role: "user" | "assistant", content: ContentBlockParam[]) => {
    if (!content.length) return;
    const last = messages.at(-1);
    if (last?.role === role)
      (last.content as ContentBlockParam[]).push(...content);
    else messages.push({ role, content });
  };
  for (const turn of turns) {
    switch (turn.role) {
      case "user":
        add("user", blocksOf(turn.content));
        break;
      case "tool":
        add("user", [
          {
            type: "tool_result",
            tool_use_id: turn.toolCallId,
            ...(members.has(turn.toolCallId) && {
              toolset_name: members.get(turn.toolCallId) ?? null,
            }),
            content:
              typeof turn.content === "string"
                ? turn.content
                : members.get(turn.toolCallId) === "browser"
                  ? blocksOf(turn.content).map(browserState)
                  : blocksOf(turn.content),
          },
        ]);
        break;
      case "assistant": {
        if (
          turn.providerMetadata &&
          turn.providerMetadata.provider !== "anthropic"
        )
          throw new Error("Provider metadata mismatch");
        const stored = z
          .array(z.looseObject({ type: z.string() }))
          .optional()
          .parse(turn.providerMetadata?.data["contentBlocks"]);
        const sets = stored?.flatMap((block) =>
          block.type === "tool_use" && typeof block["toolset_name"] === "string"
            ? [block["toolset_name"]]
            : [],
        );
        let calls = 0;
        const replayed: object[] | undefined = sets?.every((set) =>
          active.includes(set),
        )
          ? stored?.map((block) => {
              if (block.type !== "tool_use") return block;
              const id = turn.toolCalls[calls++]?.id ?? block["id"];
              const set = block["toolset_name"];
              if (typeof set === "string" && typeof id === "string")
                members.set(id, set);
              return { ...block, id };
            })
          : undefined;
        add(
          "assistant",
          replayed
            ? (replayed as ContentBlockParam[])
            : [
                ...thinkingBlocks.parse(
                  turn.providerMetadata?.data["thinkingBlocks"] ?? [],
                ),
                ...(turn.content
                  ? [{ type: "text" as const, text: turn.content }]
                  : []),
                ...turn.toolCalls.map((call) => ({
                  type: "tool_use" as const,
                  id: call.id,
                  name: call.name,
                  input: objectArgs(call.args),
                })),
              ],
        );
      }
    }
  }
  return messages;
}

const finishReasons: Record<string, ProviderResult["finishReason"]> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  refusal: "refusal",
};

function toResult(
  message: {
    content: ContentBlock[];
    stop_reason: string | null;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens?: number | null;
      cache_read_input_tokens?: number | null;
    };
  },
  natives: Record<string, string> = {},
): ProviderResult {
  const replay = message.content.some(
    (block) =>
      block.type === "thinking" ||
      block.type === "redacted_thinking" ||
      block.type === "server_tool_use" ||
      (block.type === "tool_use" && !!block.toolset_name),
  );
  const sources = uniqueSources(
    message.content.flatMap((block) =>
      block.type === "web_search_tool_result" && Array.isArray(block.content)
        ? block.content.map(({ url, title }) => ({ url, title }))
        : [],
    ),
  );
  const serverToolCalls = message.content.filter(
    (block) => block.type === "server_tool_use",
  ).length;
  const { usage } = message;
  return {
    usage: {
      inputTokens:
        usage.input_tokens +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
      ...(usage.cache_read_input_tokens && {
        cacheReadTokens: usage.cache_read_input_tokens,
      }),
      ...(usage.cache_creation_input_tokens && {
        cacheWriteTokens: usage.cache_creation_input_tokens,
      }),
      ...(serverToolCalls && { serverToolCalls }),
    },
    content: message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join(""),
    toolCalls: message.content.flatMap((block) =>
      block.type !== "tool_use"
        ? []
        : block.toolset_name && natives[block.toolset_name]
          ? [
              {
                id: block.id,
                name: natives[block.toolset_name] ?? "",
                args: { ...objectArgs(block.input), action: block.name },
              },
            ]
          : [{ id: block.id, name: block.name, args: block.input }],
    ),
    finishReason: finishReasons[message.stop_reason ?? ""] ?? "other",
    ...(replay
      ? {
          providerMetadata: {
            provider: "anthropic",
            data: {
              contentBlocks: message.content,
              ...(sources.length && { sources }),
            },
          },
        }
      : {}),
  };
}

export function nativeAnthropicAdapter(
  settings: AnthropicSettings,
): ProviderAdapter {
  let sdk:
    | Promise<{ client: Anthropic; APIError: typeof Anthropic.APIError }>
    | undefined;
  const load = () =>
    (sdk ??= import("@anthropic-ai/sdk").then(({ default: Client }) => ({
      client: new Client(clientOptions(settings)),
      APIError: Client.APIError,
    })));
  const params = (
    request: ProviderRequest,
    natives: Partial<Record<Native, ToolSpec>>,
  ): MessageCreateParamsNonStreaming => {
    request.signal.throwIfAborted();
    const cache = settings.promptCache ?? "5m";
    const cacheControl =
      cache === "off"
        ? undefined
        : {
            type: "ephemeral" as const,
            ...(cache === "1h" && { ttl: cache }),
          };
    const tools: ToolUnion[] = [
      ...request.tools
        .filter((tool) => !Object.values(natives).includes(tool))
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters as { type: "object" },
        })),
      ...(Object.entries(natives) as [Native, ToolSpec][]).map(([name, spec]) =>
        nativeToolset(name, spec),
      ),
      ...(settings.serverTools ?? []).map((name): ToolUnion =>
        name === "web_search"
          ? {
              type: "web_search_20260318",
              name,
              ...(settings.webSearch?.maxUses && {
                max_uses: settings.webSearch.maxUses,
              }),
              ...(settings.webSearch?.allowedDomains && {
                allowed_domains: settings.webSearch.allowedDomains,
              }),
            }
          : { type: "code_execution_20260521", name },
      ),
    ];
    return {
      model: settings.model,
      max_tokens: settings.maxTokens,
      system:
        cacheControl && request.system
          ? [
              {
                type: "text",
                text: request.system,
                cache_control: cacheControl,
              },
            ]
          : request.system,
      ...(cacheControl && { cache_control: cacheControl }),
      messages: toMessages(request.messages, Object.keys(natives)),
      ...(tools.length && { tools }),
      ...(settings.effort && { output_config: { effort: settings.effort } }),
      ...(settings.thinkingDisplay && {
        thinking: { type: "adaptive", display: settings.thinkingDisplay },
      }),
    };
  };
  async function* streamLeg(
    body: MessageCreateParamsNonStreaming,
    signal: AbortSignal,
  ): AsyncGenerator<ProviderDelta, Message> {
    const { client, APIError } = await load();
    for (let attempt = 0; ; attempt++) {
      let started = false;
      try {
        const stream = client.messages.stream(body, { signal });
        for await (const event of stream)
          if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            started = true;
            yield { type: "text", delta: event.delta.text };
          }
        return await stream.finalMessage();
      } catch (error) {
        if (
          started ||
          signal.aborted ||
          attempt >= settings.maxRetries ||
          !streamedTransient(error, APIError)
        )
          throw error;
        await abortable(
          () =>
            new Promise((resolve) =>
              setTimeout(resolve, retryDelayMs(error, attempt)),
            ),
          signal,
        );
      }
    }
  }
  async function* generate(
    request: ProviderRequest,
  ): AsyncGenerator<ProviderDelta, ProviderResult> {
    const natives = nativeSpecs(settings.model, request.tools);
    const base = params(request, natives);
    const content: ContentBlock[] = [];
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    for (let leg = 0; ; leg++) {
      const message = yield* streamLeg(
        {
          ...base,
          messages: [
            ...base.messages,
            ...(content.length
              ? [
                  {
                    role: "assistant" as const,
                    content: content as ContentBlockParam[],
                  },
                ]
              : []),
          ],
        },
        request.signal,
      );
      request.signal.throwIfAborted();
      content.push(...message.content);
      for (const key of Object.keys(usage) as (keyof typeof usage)[])
        usage[key] += message.usage[key] ?? 0;
      if (message.stop_reason !== "pause_turn" || leg === maxContinuations)
        return toResult({ ...message, content, usage }, nativeNames(natives));
    }
  }
  return {
    name: "anthropic",
    capabilities: { toolCalling: true, vision: true, retries: true },
    async complete(request) {
      const run = generate(request);
      for (;;) {
        const next = await run.next();
        if (next.done) return next.value;
      }
    },
    stream: generate,
  };
}
