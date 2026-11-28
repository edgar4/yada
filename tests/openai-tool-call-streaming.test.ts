import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "../src/index.js";
import type { ProviderRequest, ProviderResult } from "../src/index.js";
import { json, stubFetch } from "./helpers/http.js";
afterEach(() => vi.unstubAllGlobals());
const request: ProviderRequest = {
  system: "s",
  messages: [{ role: "user", content: "Hi" }],
  tools: [],
  signal: AbortSignal.timeout(5000),
};
const provider = () =>
  createProvider({
    provider: "openai-compatible",
    baseUrl: "http://localhost:1/v1",
    model: "m",
  });
const stream = (deltas: object[]) =>
  new Response(
    [
      ...deltas.map((delta, index) => ({
        id: "c",
        object: "chat.completion.chunk",
        created: 1,
        model: "m",
        choices: [
          {
            index: 0,
            delta,
            finish_reason: index === deltas.length - 1 ? "tool_calls" : null,
          },
        ],
      })),
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
async function collect(): Promise<ProviderResult> {
  const run = provider().stream?.(request);
  if (!run) throw new Error("Missing stream");
  for (;;) {
    const next = await run.next();
    if (next.done) return next.value;
  }
}
const fn = (name: string, args: string) => ({ name, arguments: args });

describe("streamed tool calls", () => {
  it("keeps a name the server resends in every chunk", async () => {
    stubFetch(() =>
      stream([
        {
          tool_calls: [{ index: 0, id: "a", function: fn("lookup", '{"id":') }],
        },
        { tool_calls: [{ index: 0, function: fn("lookup", '"x"}') }] },
      ]),
    );
    expect((await collect()).toolCalls).toEqual([
      { id: "a", name: "lookup", args: { id: "x" } },
    ]);
  });

  it("separates parallel calls that reuse an index", async () => {
    stubFetch(() =>
      stream([
        { tool_calls: [{ index: 0, id: "a", function: fn("lookup", "{}") }] },
        { tool_calls: [{ index: 0, id: "b", function: fn("search", "{}") }] },
      ]),
    );
    expect((await collect()).toolCalls).toEqual([
      { id: "a", name: "lookup", args: {} },
      { id: "b", name: "search", args: {} },
    ]);
  });
});

describe("usage", () => {
  it("keeps the token fields a server reports", async () => {
    stubFetch(() =>
      json({
        id: "c",
        object: "chat.completion",
        created: 1,
        model: "m",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          },
        ],
        usage: { prompt_tokens: 12 },
      }),
    );
    expect((await provider().complete(request)).usage).toEqual({
      inputTokens: 12,
      outputTokens: 0,
    });
  });
});
