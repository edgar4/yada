import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computerTool,
  createFakeComputer,
  createProvider,
} from "../src/index.js";
import type { ComputerMode, ProviderRequest, Turn } from "../src/index.js";
import { claudeReply, stubFetch } from "./helpers/http.js";
afterEach(() => vi.unstubAllGlobals());

const allow = () => Promise.resolve(true);
const spec = (mode: ComputerMode = "auto", name?: string) =>
  computerTool({
    computer: createFakeComputer(),
    authorize: allow,
    mode,
    ...(name ? { name } : {}),
  }).spec;
const lookup = {
  name: "lookup",
  description: "Lookup",
  parameters: { type: "object", properties: {} },
};
const request = (
  messages: Turn[],
  tools = [lookup, spec()],
): ProviderRequest => ({
  system: "Help",
  messages,
  tools,
  signal: AbortSignal.timeout(5000),
});
const claude = (model = "claude-opus-5-5") =>
  createProvider({
    provider: "anthropic",
    apiKey: "k",
    model,
    serverTools: [],
  });
const go: Turn[] = [{ role: "user", content: "Go" }];

describe("anthropic computer toolset", () => {
  it("declares the toolset instead of a function tool", async () => {
    const calls = stubFetch(() => claudeReply());
    await claude().complete(request(go));
    expect(calls[0]?.body["tools"]).toEqual([
      {
        name: "lookup",
        description: "Lookup",
        input_schema: lookup.parameters,
      },
      { type: "computer_toolset_20260801" },
    ]);
  });

  it("disables members the tool does not offer", async () => {
    const calls = stubFetch(() => claudeReply());
    await claude("claude-sonnet-5-5").complete(request(go, [spec("observe")]));
    const [toolset] = calls[0]?.body["tools"] as {
      configs: Record<string, unknown>;
    }[];
    expect(Object.keys(toolset?.configs ?? {})).toHaveLength(13);
    expect(toolset?.configs).toMatchObject({
      left_click: { enabled: false },
      type: { enabled: false },
    });
    expect(toolset?.configs).not.toHaveProperty("screenshot");
    expect(toolset?.configs).not.toHaveProperty("zoom");
  });

  it("maps member calls to the computer tool and echoes toolset_name on results", async () => {
    const blocks = [
      {
        type: "tool_use",
        id: "u1",
        name: "left_click",
        toolset_name: "computer",
        input: { coordinate: [5, 6] },
      },
      {
        type: "tool_use",
        id: "u2",
        name: "screenshot",
        toolset_name: "computer",
        input: {},
      },
      { type: "tool_use", id: "u3", name: "lookup", input: {} },
    ];
    const calls = stubFetch((n) =>
      n === 1 ? claudeReply(blocks, "tool_use") : claudeReply(),
    );
    const provider = claude();
    const first = await provider.complete(
      request(go, [lookup, spec("auto", "screen")]),
    );
    expect(first.toolCalls).toEqual([
      {
        id: "u1",
        name: "screen",
        args: { action: "left_click", coordinate: [5, 6] },
      },
      { id: "u2", name: "screen", args: { action: "screenshot" } },
      { id: "u3", name: "lookup", args: {} },
    ]);
    expect(first.providerMetadata?.data["contentBlocks"]).toEqual(blocks);
    await provider.complete(
      request(
        [
          ...go,
          {
            role: "assistant",
            content: "",
            toolCalls: first.toolCalls,
            ...(first.providerMetadata && {
              providerMetadata: first.providerMetadata,
            }),
          },
          { role: "tool", toolCallId: "u1", name: "screen", content: "OK" },
          { role: "tool", toolCallId: "u2", name: "screen", content: "OK" },
          { role: "tool", toolCallId: "u3", name: "lookup", content: "x" },
        ],
        [lookup, spec("auto", "screen")],
      ),
    );
    const messages = calls[1]?.body["messages"] as {
      content: object[];
    }[];
    expect(messages[1]?.content).toEqual(blocks);
    expect(messages[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "u1",
        toolset_name: "computer",
        content: "OK",
      },
      {
        type: "tool_result",
        tool_use_id: "u2",
        toolset_name: "computer",
        content: "OK",
      },
      { type: "tool_result", tool_use_id: "u3", content: "x" },
    ]);
  });

  it("sends a function tool to models without the toolset", async () => {
    const calls = stubFetch(() => claudeReply());
    await claude("claude-opus-4-8").complete(request(go, [spec()]));
    expect(calls[0]?.body["tools"]).toMatchObject([
      { name: "computer", input_schema: { type: "object" } },
    ]);
  });
});
