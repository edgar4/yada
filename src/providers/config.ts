import { z } from "zod";
import { createAnthropicProvider } from "./anthropic.js";
import { createOpenAIProvider } from "./openai.js";
import { createGeminiProvider } from "./gemini.js";
import { createDeepSeekProvider } from "./deepseek.js";
import { createLocalProvider, localOptions } from "./local.js";
import { defined, modelFields, settingFields } from "./options.js";
import { transient } from "../core/transient.js";
import type {
  ProviderAdapter,
  ProviderRequest,
  ProviderResult,
  Turn,
} from "../core/contracts.js";
const factories = {
  anthropic: createAnthropicProvider,
  openai: createOpenAIProvider,
  gemini: createGeminiProvider,
  deepseek: createDeepSeekProvider,
};
const unsupportedByChat = [
  "effort",
  "thinkingDisplay",
  "promptCache",
  "serverTools",
  "webSearch",
] as const;
const cloudConfig = z
  .strictObject({
    provider: z.enum(["anthropic", "openai", "gemini", "deepseek"]),
    ...modelFields,
    ...settingFields,
  })
  .superRefine((config, ctx) => {
    if (config.provider !== "deepseek") return;
    for (const key of unsupportedByChat) {
      const value = config[key];
      if (value !== undefined && !(Array.isArray(value) && !value.length))
        ctx.addIssue({ code: "custom", path: [key], message: "unsupported" });
    }
  });
export type ProviderConfig =
  z.input<typeof cloudConfig> | z.input<typeof localOptions>;
const localProviders: readonly unknown[] = localOptions.shape.provider.options;
export const providers = [
  ...cloudConfig.shape.provider.options,
  ...localOptions.shape.provider.options,
];

const envNames: Record<string, string> = {
  provider: "YADA_LLM_PROVIDER",
  apiKey: "YADA_LLM_API_KEY",
  baseUrl: "YADA_LLM_BASE_URL",
  model: "YADA_LLM_MODEL",
  fallbackModel: "YADA_LLM_FALLBACK_MODEL",
  effort: "YADA_LLM_EFFORT",
  thinkingDisplay: "YADA_LLM_THINKING_DISPLAY",
  promptCache: "YADA_LLM_PROMPT_CACHE",
  serverTools: "YADA_LLM_SERVER_TOOLS",
  headers: "YADA_LLM_HEADERS",
  vision: "YADA_LLM_VISION",
  maxTokens: "YADA_LLM_MAX_TOKENS",
  temperature: "YADA_LLM_TEMPERATURE",
  maxRetries: "YADA_LLM_MAX_RETRIES",
  timeoutMs: "YADA_LLM_TIMEOUT_MS",
  webSearch: "YADA_LLM_WEB_SEARCH_MAX_USES or YADA_LLM_WEB_SEARCH_DOMAINS",
  "webSearch.maxUses": "YADA_LLM_WEB_SEARCH_MAX_USES",
  "webSearch.allowedDomains": "YADA_LLM_WEB_SEARCH_DOMAINS",
};

function invalid(config: Record<string, unknown>, error: z.ZodError) {
  if (!(providers as readonly unknown[]).includes(config["provider"]))
    return new Error(
      `Invalid provider configuration: YADA_LLM_PROVIDER must be one of ${providers.join(", ")}.`,
    );
  const messages = error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys")
      return issue.keys.map(
        (key) => `${envNames[key] ?? key} is not supported`,
      );
    const key = (
      issue.path[0] === "webSearch"
        ? issue.path.slice(0, 2)
        : issue.path.slice(0, 1)
    ).join(".");
    const name = key ? (envNames[key] ?? key) : "YADA_LLM_BASE_URL";
    const value = key
      .split(".")
      .reduce<unknown>(
        (node, part) => (node as Record<string, unknown> | undefined)?.[part],
        config,
      );
    if (!key || value === undefined)
      return [`${name} is required for ${String(config["provider"])}`];
    if (issue.code === "custom")
      return [`${name} is not supported for ${String(config["provider"])}`];
    if (issue.code === "invalid_value")
      return [`${name} must be one of ${issue.values.join(", ")}`];
    return [`${name} is invalid`];
  });
  return new Error(
    `Invalid provider configuration: ${[...new Set(messages)].join("; ")}.`,
  );
}

function parseConfig(input: ProviderConfig) {
  const config = defined(input) as Record<string, unknown>;
  const local = localOptions.safeParse(config);
  if (local.success) return { local: local.data };
  const cloud = cloudConfig.safeParse(config);
  if (cloud.success) return { cloud: cloud.data };
  throw invalid(
    config,
    localProviders.includes(config["provider"]) ? local.error : cloud.error,
  );
}

const fallbackMark = "fallback";
const fromFallback = (turn: Turn) =>
  turn.role === "assistant" &&
  turn.providerMetadata?.data[fallbackMark] === true;
const stripped = (
  request: ProviderRequest,
  drop: (turn: Turn) => boolean,
): ProviderRequest => ({
  ...request,
  messages: request.messages.map((turn) => {
    if (turn.role !== "assistant" || !turn.providerMetadata || !drop(turn))
      return turn;
    return {
      role: turn.role,
      content: turn.content,
      toolCalls: turn.toolCalls,
    };
  }),
});
const marked = (result: ProviderResult): ProviderResult =>
  result.providerMetadata
    ? {
        ...result,
        providerMetadata: {
          ...result.providerMetadata,
          data: { ...result.providerMetadata.data, [fallbackMark]: true },
        },
      }
    : result;

export function withFallback(
  primary: ProviderAdapter,
  fallback: ProviderAdapter,
): ProviderAdapter {
  const toPrimary = (request: ProviderRequest) =>
    stripped(request, fromFallback);
  const toFallback = (request: ProviderRequest) =>
    stripped(request, (turn) => !fromFallback(turn));
  const failover = (error: unknown, signal: AbortSignal) => {
    if (signal.aborted || !transient(error)) throw error;
  };
  const primaryStream = primary.stream?.bind(primary);
  const fallbackStream = fallback.stream?.bind(fallback);
  const a = primary.capabilities;
  const b = fallback.capabilities;
  return {
    name: primary.name,
    capabilities: {
      toolCalling: a.toolCalling && b.toolCalling,
      vision: Boolean(a.vision && b.vision),
      retries: Boolean(a.retries && b.retries),
    },
    async complete(request) {
      try {
        return await primary.complete(toPrimary(request));
      } catch (error) {
        failover(error, request.signal);
        return marked(await fallback.complete(toFallback(request)));
      }
    },
    ...(primaryStream &&
      fallbackStream && {
        async *stream(request) {
          let started = false;
          try {
            const run = primaryStream(toPrimary(request));
            for (;;) {
              const next = await run.next();
              if (next.done) return next.value;
              started = true;
              yield next.value;
            }
          } catch (error) {
            if (started) throw error;
            failover(error, request.signal);
            return marked(yield* fallbackStream(toFallback(request)));
          }
        },
      }),
  };
}

export function createProvider(input: ProviderConfig): ProviderAdapter {
  const parsed = parseConfig(input);
  if (parsed.local) {
    const { fallbackModel, ...options } = parsed.local;
    const primary = createLocalProvider(options);
    return fallbackModel
      ? withFallback(
          primary,
          createLocalProvider({ ...options, model: fallbackModel }),
        )
      : primary;
  }
  const { provider, fallbackModel, ...options } = parsed.cloud;
  const primary = factories[provider](options);
  return fallbackModel
    ? withFallback(
        primary,
        factories[provider]({ ...options, model: fallbackModel }),
      )
    : primary;
}

const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
const json = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};
const flag = (value: string) =>
  value === "true" ? true : value === "false" ? false : value;

type Env = Readonly<Record<string, string | undefined>>;

export function providerConfigFromEnv(env: Env): ProviderConfig {
  const read = (key: string) => env[envNames[key] ?? ""]?.trim() || undefined;
  const number = (key: string) => {
    const value = read(key);
    return value === undefined ? undefined : Number(value);
  };
  const serverTools = read("serverTools");
  const domains = read("webSearch.allowedDomains");
  const webSearch = defined({
    maxUses: number("webSearch.maxUses"),
    allowedDomains: domains && list(domains),
  });
  const headers = read("headers");
  const vision = read("vision");
  const config = defined({
    ...Object.fromEntries(
      [
        "provider",
        "apiKey",
        "baseUrl",
        "model",
        "fallbackModel",
        "effort",
        "thinkingDisplay",
        "promptCache",
      ].map((key) => [key, read(key)]),
    ),
    ...Object.fromEntries(
      ["maxTokens", "temperature", "maxRetries", "timeoutMs"].map((key) => [
        key,
        number(key),
      ]),
    ),
    serverTools:
      serverTools && (serverTools === "none" ? [] : list(serverTools)),
    headers: headers && json(headers),
    vision: vision && flag(vision),
    ...(Object.keys(webSearch).length && { webSearch }),
  });
  const parsed = parseConfig(config as ProviderConfig);
  return parsed.local ?? parsed.cloud;
}

const priceNames = {
  inputMicrosPer1k: "YADA_LLM_PRICE_INPUT_PER_1K",
  outputMicrosPer1k: "YADA_LLM_PRICE_OUTPUT_PER_1K",
  cacheReadMicrosPer1k: "YADA_LLM_PRICE_CACHE_READ_PER_1K",
  cacheWriteMicrosPer1k: "YADA_LLM_PRICE_CACHE_WRITE_PER_1K",
} as const;

export function pricingFromEnv(env: Env) {
  const values = Object.entries(priceNames).flatMap(([key, name]) => {
    const value = env[name]?.trim();
    return value ? [[key, Number(value), name] as const] : [];
  });
  if (!values.length) return undefined;
  const bad = values.find(([, value]) => !(value >= 0));
  if (bad)
    throw new Error(`Invalid pricing configuration: ${bad[2]} is invalid.`);
  const pricing = Object.fromEntries(
    values.map(([key, value]) => [key, value]),
  );
  for (const key of ["inputMicrosPer1k", "outputMicrosPer1k"] as const)
    if (pricing[key] === undefined)
      throw new Error(
        `Invalid pricing configuration: ${priceNames[key]} is required.`,
      );
  return pricing as {
    inputMicrosPer1k: number;
    outputMicrosPer1k: number;
    cacheReadMicrosPer1k?: number;
    cacheWriteMicrosPer1k?: number;
  };
}
