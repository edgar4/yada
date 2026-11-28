import { expect, it } from "vitest";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { coordinateOAuthTransport } from "../src/connectors/mcp/oauth-transport.js";
import { createMcpOAuth, type McpOAuthStore } from "../src/index.js";

const oauth = () =>
  createMcpOAuth({
    serverUrl: "https://mcp.example/mcp",
    redirectUrl: "https://app.example/callback",
    identity: { actorId: "a", tenantId: "t" },
    store: {} as McpOAuthStore,
    redirect: () => Promise.resolve(),
  });
const transport = () =>
  new StreamableHTTPClientTransport(new URL("https://mcp.example/mcp"));

it("relies on an SDK transport that still has the background SSE hook", () => {
  expect(
    typeof (transport() as unknown as Record<string, unknown>)[
      "_startOrAuthSse"
    ],
  ).toBe("function");
});
it("fails loudly when the SDK background SSE hook is missing", () => {
  const target = transport();
  Object.defineProperty(target, "_startOrAuthSse", { value: undefined });
  expect(() => {
    coordinateOAuthTransport(target, oauth());
  }).toThrow("Unsupported MCP OAuth transport");
});
