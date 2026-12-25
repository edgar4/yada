import type OpenAI from "openai";
import type {
  Response,
  ResponseComputerToolCall,
  ResponseCreateParamsNonStreaming,
  ResponseInputContent,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";
import { z } from "zod";
import { contentText, uniqueSources } from "../../core/content.js";
import { isToolError } from "../../core/tool.js";
import { argumentsJson, clientOptions, withTrailingImages } from "../shared.js";
import type {
  Content,
  ProviderAdapter,
  ProviderRequest,
  ProviderResult,
  ToolSpec,
  Turn,
} from "../../core/contracts.js";
import type { ServerToolSettings } from "../options.js";
import { toResult, type OpenAISettings } from "./openai.js";

const inputOf = (content: Content): string | ResponseInputContent[] =>
  typeof content === "string"
    ? content
    : content.map((part) =>
        part.type === "text"
          ? { type: "input_text", text: part.text }
          : {
              type: "input_image",
              detail: "auto",
              image_url: `data:${part.mimeType};base64,${part.data}`,
            },
      );

const reasoningItems = z.array(z.looseObject({ type: z.literal("reasoning") }));
const serverItems = z.array(
  z.looseObject({ type: z.enum(["web_search_call", "code_interpreter_call"]) }),
);

const computerItems = z.array(
  z.looseObject({
    type: z.literal("computer_call"),
    call_id: z.string(),
    pending_safety_checks: z
      .array(z.looseObject({ id: z.string() }))
      .optional(),
  }),
);
type ComputerItem = z.infer<typeof computerItems>[number];
const computerSpec = (model: string, tools: readonly ToolSpec[]) =>
  /^gpt-6/.test(model)
    ? tools.find((tool) => tool.native === "computer")
    : undefined;
const blank =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const keyNames: Record<string, string> = {
  CTRL: "ctrl",
  CONTROL: "ctrl",
  SHIFT: "shift",
  ALT: "alt",
  OPTION: "alt",
  CMD: "super",
  COMMAND: "super",
  META: "super",
  ENTER: "Return",
  RETURN: "Return",
  ESC: "Escape",
  ESCAPE: "Escape",
  TAB: "Tab",
  SPACE: "space",
  BACKSPACE: "BackSpace",
  DEL: "Delete",
  DELETE: "Delete",
  HOME: "Home",
  END: "End",
  PAGEUP: "Page_Up",
  PAGEDOWN: "Page_Down",
  UP: "Up",
  DOWN: "Down",
  LEFT: "Left",
  RIGHT: "Right",
  ARROWUP: "Up",
  ARROWDOWN: "Down",
  ARROWLEFT: "Left",
  ARROWRIGHT: "Right",
};
const keys = (list: readonly string[] | null | undefined) =>
  list?.length
    ? list
        .map(
          (key) =>
            keyNames[key.toUpperCase()] ??
            (key.length === 1 ? key.toLowerCase() : key),
        )
        .join("+")
    : undefined;
const at = (x: number, y: number) =>
  [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))] as const;
const modifiers = (list: readonly string[] | null | undefined) => {
  const text = keys(list);
  return text ? { text } : {};
};
function toActions(item: ResponseComputerToolCall) {
  const list = item.actions ?? (item.action ? [item.action] : []);
  return list.flatMap((action): Record<string, unknown>[] => {
    switch (action.type) {
      case "click":
        return action.button === "back" || action.button === "forward"
          ? [
              {
                action: "key",
                text: `alt+${action.button === "back" ? "Left" : "Right"}`,
              },
            ]
          : [
              {
                action: {
                  left: "left_click",
                  right: "right_click",
                  wheel: "middle_click",
                }[action.button],
                coordinate: at(action.x, action.y),
                ...modifiers(action.keys),
              },
            ];
      case "double_click":
        return [
          {
            action: "double_click",
            coordinate: at(action.x, action.y),
            ...modifiers(action.keys),
          },
        ];
      case "drag": {
        const first = action.path[0];
        const last = action.path.at(-1);
        return first && last
          ? [
              {
                action: "left_click_drag",
                start_coordinate: at(first.x, first.y),
                coordinate: at(last.x, last.y),
              },
            ]
          : [];
      }
      case "move":
        return [{ action: "mouse_move", coordinate: at(action.x, action.y) }];
      case "scroll": {
        const vertical = Math.abs(action.scroll_y) >= Math.abs(action.scroll_x);
        const delta = vertical ? action.scroll_y : action.scroll_x;
        return delta
          ? [
              {
                action: "scroll",
                coordinate: at(action.x, action.y),
                scroll_direction: vertical
                  ? delta > 0
                    ? "down"
                    : "up"
                  : delta > 0
                    ? "right"
                    : "left",
                scroll_amount: Math.min(
                  100,
                  Math.max(1, Math.round(Math.abs(delta) / 100)),
                ),
                ...modifiers(action.keys),
              },
            ]
          : [];
      }
      case "keypress": {
        const text = keys(action.keys);
        return text ? [{ action: "key", text }] : [];
      }
      case "type":
        return action.text ? [{ action: "type", text: action.text }] : [];
      case "wait":
        return [{ action: "wait", duration: 1 }];
      case "screenshot":
        return [];
    }
  });
}

function computerOutput(
  turn: Extract<Turn, { role: "tool" }>,
  item: ComputerItem,
): ResponseInputItem[] {
  const parts = typeof turn.content === "string" ? [] : turn.content;
  const image = parts.filter((part) => part.type === "image").at(-1);
  const text = contentText(
    typeof turn.content === "string"
      ? turn.content
      : parts.filter((part) => part.type === "text"),
  );
  const acknowledged =
    image &&
    !["denied", "invalid_arguments", "tool_failed"].some((code) =>
      isToolError(turn.content, code),
    )
      ? item.pending_safety_checks
      : undefined;
  return [
    {
      type: "computer_call_output",
      call_id: turn.toolCallId,
      output: {
        type: "computer_screenshot",
        image_url: image
          ? `data:${image.mimeType};base64,${image.data}`
          : blank,
      },
      ...(acknowledged?.length && { acknowledged_safety_checks: acknowledged }),
    },
    ...(text ? [{ role: "user" as const, content: text }] : []),
  ];
}

function toItems(
  turn: Turn,
  name: string,
  computer: string | undefined,
  calls: Map<string, ComputerItem>,
): ResponseInputItem[] {
  switch (turn.role) {
    case "user":
      return [{ role: "user", content: inputOf(turn.content) }];
    case "assistant": {
      const { providerMetadata } = turn;
      if (
        providerMetadata &&
        (providerMetadata.provider !== name ||
          providerMetadata.data["api"] !== "responses")
      )
        throw new Error("Provider metadata mismatch");
      const stored = computerItems.parse(
        providerMetadata?.data["computerCalls"] ?? [],
      );
      let next = 0;
      return [
        ...(reasoningItems.parse(
          providerMetadata?.data["reasoning"] ?? [],
        ) as unknown as ResponseInputItem[]),
        ...(serverItems.parse(
          providerMetadata?.data["serverItems"] ?? [],
        ) as unknown as ResponseInputItem[]),
        ...(turn.content
          ? [{ role: "assistant" as const, content: turn.content }]
          : []),
        ...turn.toolCalls.map((call): ResponseInputItem => {
          const item = call.name === computer ? stored[next++] : undefined;
          if (!item)
            return {
              type: "function_call",
              call_id: call.id,
              name: call.name,
              arguments: argumentsJson(call.args),
            };
          calls.set(call.id, item);
          return { ...item, call_id: call.id } as unknown as ResponseInputItem;
        }),
      ];
    }
    case "tool": {
      const item = calls.get(turn.toolCallId);
      if (item) return computerOutput(turn, item);
      return [
        {
          type: "function_call_output",
          call_id: turn.toolCallId,
          output: contentText(turn.content),
        },
      ];
    }
  }
}

function toProviderResult(
  response: Response,
  name: string,
  computer?: string,
): ProviderResult {
  if (response.status === "failed" || response.status === "cancelled")
    throw new Error(response.error?.message ?? "Model response failed");
  const reasoning = response.output.filter((item) => item.type === "reasoning");
  const parts = response.output.flatMap((item) =>
    item.type === "message" ? item.content : [],
  );
  const serverCalls = response.output.filter(
    (item) =>
      item.type === "web_search_call" || item.type === "code_interpreter_call",
  );
  const sources = uniqueSources(
    parts.flatMap((part) =>
      part.type === "output_text"
        ? part.annotations.flatMap((note) =>
            note.type === "url_citation"
              ? [{ url: note.url, title: note.title }]
              : [],
          )
        : [],
    ),
  );
  const computerCalls = computer
    ? response.output.filter((item) => item.type === "computer_call")
    : [];
  const reason = response.incomplete_details?.reason;
  const { usage } = response;
  const result = toResult({
    content: parts
      .flatMap((part) => (part.type === "output_text" ? [part.text] : []))
      .join(""),
    calls: response.output.flatMap((item) =>
      item.type === "function_call"
        ? [{ id: item.call_id, name: item.name, arguments: item.arguments }]
        : computer && item.type === "computer_call"
          ? [
              {
                id: item.call_id,
                name: computer,
                arguments: JSON.stringify({
                  actions: toActions(item),
                  ...(item.pending_safety_checks.length && {
                    confirm: item.pending_safety_checks
                      .map((check) => check.message ?? check.code ?? check.id)
                      .join("; "),
                  }),
                }),
              },
            ]
          : [],
    ),
    finish:
      response.status === "incomplete"
        ? reason === "max_output_tokens"
          ? "length"
          : reason
        : "stop",
    refused: parts.some((part) => part.type === "refusal"),
    usage: usage && {
      prompt_tokens: usage.input_tokens,
      completion_tokens: usage.output_tokens,
      prompt_tokens_details: {
        cached_tokens: usage.input_tokens_details.cached_tokens,
      },
    },
  });
  return {
    ...result,
    ...(serverCalls.length &&
      result.usage && {
        usage: { ...result.usage, serverToolCalls: serverCalls.length },
      }),
    ...((reasoning.length || serverCalls.length || computerCalls.length) && {
      providerMetadata: {
        provider: name,
        data: {
          api: "responses",
          ...(reasoning.length && { reasoning }),
          ...(serverCalls.length && { serverItems: serverCalls }),
          ...(computerCalls.length && { computerCalls }),
          ...(sources.length && { sources }),
        },
      },
    }),
  };
}

export function nativeOpenAIResponsesAdapter(
  settings: OpenAISettings & ServerToolSettings,
): ProviderAdapter {
  let sdk: Promise<OpenAI> | undefined;
  const load = () =>
    (sdk ??= import("openai").then(
      ({ default: Client }) => new Client(clientOptions(settings)),
    ));
  const params = (
    request: ProviderRequest,
  ): ResponseCreateParamsNonStreaming => {
    request.signal.throwIfAborted();
    const computer = computerSpec(settings.model, request.tools);
    const calls = new Map<string, ComputerItem>();
    const tools: Tool[] = [
      ...(computer ? [{ type: "computer" as const }] : []),
      ...request.tools
        .filter((tool) => tool !== computer)
        .map((tool) => ({
          type: "function" as const,
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          strict: false,
        })),
      ...(settings.serverTools ?? []).map((name): Tool =>
        name === "web_search"
          ? {
              type: "web_search",
              ...(settings.webSearch?.allowedDomains && {
                filters: {
                  allowed_domains: settings.webSearch.allowedDomains,
                },
              }),
            }
          : {
              type: "code_interpreter",
              container: { type: "auto" },
            },
      ),
    ];
    return {
      model: settings.model,
      instructions: request.system,
      input: withTrailingImages<ResponseInputItem[]>(
        request.messages,
        (turn) => toItems(turn, settings.name, computer?.name, calls),
        (images) => [{ role: "user", content: inputOf(images) }],
        (turn) => turn.role === "tool" && calls.has(turn.toolCallId),
      ).flat(),
      store: false,
      include: [
        "reasoning.encrypted_content",
        ...(settings.serverTools?.includes("code_execution")
          ? (["code_interpreter_call.outputs"] as const)
          : []),
      ],
      ...(tools.length && { tools }),
      ...(settings.webSearch?.maxUses && {
        max_tool_calls: settings.webSearch.maxUses,
      }),
      ...(settings.maxTokens !== undefined && {
        max_output_tokens: settings.maxTokens,
      }),
      ...(settings.temperature !== undefined && {
        temperature: settings.temperature,
      }),
      ...(settings.effort && { reasoning: { effort: settings.effort } }),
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
      const client = await load();
      const response = await client.responses.create(params(request), {
        signal: request.signal,
      });
      request.signal.throwIfAborted();
      return toProviderResult(
        response,
        settings.name,
        computerSpec(settings.model, request.tools)?.name,
      );
    },
    async *stream(request) {
      const client = await load();
      const events = await client.responses.create(
        { ...params(request), stream: true },
        { signal: request.signal },
      );
      let final: Response | undefined;
      for await (const event of events) {
        if (event.type === "response.output_text.delta")
          yield { type: "text", delta: event.delta };
        else if (
          event.type === "response.completed" ||
          event.type === "response.incomplete" ||
          event.type === "response.failed"
        )
          final = event.response;
      }
      request.signal.throwIfAborted();
      if (!final) throw new Error("Empty model stream");
      return toProviderResult(
        final,
        settings.name,
        computerSpec(settings.model, request.tools)?.name,
      );
    },
  };
}
