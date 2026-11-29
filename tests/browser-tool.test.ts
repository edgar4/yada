import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { chromium, type Browser as Chromium } from "@playwright/test";
import {
  browserTool,
  createProvider,
  playwrightBrowser,
  type Browser,
  type Content,
  type ProviderRequest,
  type ToolRun,
  type Turn,
} from "../src/index.js";
import { claudeReply, stubFetch } from "./helpers/http.js";

const identity = { actorId: "a", tenantId: "t" };
const allow = () => Promise.resolve(true);
const signal = AbortSignal.timeout(30_000);
const fakeBrowser = (): Browser & { actions: unknown[] } => {
  const actions: unknown[] = [];
  return {
    actions,
    run: (action) => {
      actions.push(action);
      return Promise.resolve("done");
    },
  };
};

describe("browserTool", () => {
  it("asks before mutating members and offers only reads in observe mode", async () => {
    const browser = fakeBrowser();
    const tool = browserTool({ browser, authorize: allow });
    const ask = vi
      .fn()
      .mockResolvedValueOnce({ action: "accept", content: {} })
      .mockResolvedValueOnce({ action: "decline" })
      .mockResolvedValueOnce({ status: "awaiting_approval", approvalId: "x" });
    const fail = vi.fn();
    const run = { ask, fail } as unknown as ToolRun;
    const click = {
      action: "left_click",
      target: { type: "ref", ref: "ref_1" },
    };
    expect(await tool.execute(click, identity, signal, run)).toBe("done");
    expect(ask).toHaveBeenCalledWith({
      message: `Allow the browser action ${JSON.stringify(click)}?`,
      requestedSchema: { type: "object", properties: {} },
    });
    expect(await tool.execute(click, identity, signal, run)).toContain(
      "declined",
    );
    await expect(tool.execute(click, identity, signal, run)).rejects.toThrow(
      "suspended",
    );
    expect(await tool.execute(click, identity, signal)).toContain(
      "not available",
    );
    expect(await tool.execute({ action: "read_page" }, identity, signal)).toBe(
      "done",
    );
    await expect(
      tool.execute({ action: "left_click" }, identity, signal),
    ).rejects.toThrow("target");
    expect(browser.actions).toHaveLength(2);
    expect(fail).toHaveBeenCalledOnce();

    const observe = browserTool({ browser, authorize: allow, mode: "observe" });
    expect(
      (
        observe.spec.parameters as {
          properties: { action: { enum: string[] } };
        }
      ).properties.action.enum,
    ).not.toContain("left_click");
    await expect(observe.execute(click, identity, signal)).rejects.toThrow(
      "not available",
    );
  });
});

describe("anthropic browser toolset", () => {
  afterEach(() => vi.unstubAllGlobals());
  const spec = (mode?: "observe") =>
    browserTool({
      browser: fakeBrowser(),
      authorize: allow,
      ...(mode && { mode }),
    }).spec;
  const request = (messages: Turn[], tools = [spec()]): ProviderRequest => ({
    system: "Help",
    messages,
    tools,
    signal: AbortSignal.timeout(5000),
  });
  const claude = (model: string) =>
    createProvider({
      provider: "anthropic",
      apiKey: "k",
      model,
      serverTools: [],
    });
  const go: Turn[] = [{ role: "user", content: "Go" }];

  it("declares the toolset on supported models only", async () => {
    const calls = stubFetch(() => claudeReply());
    await claude("claude-opus-4-8").complete(request(go));
    await claude("claude-sonnet-5-5").complete(request(go, [spec("observe")]));
    await claude("claude-opus-4-6").complete(request(go));
    expect(calls[0]?.body["tools"]).toEqual([
      { type: "browser_toolset_20260801" },
    ]);
    const [observed] = calls[1]?.body["tools"] as { configs: object }[];
    expect(observed?.configs).toMatchObject({
      navigate: { enabled: false },
      new_tab: { enabled: false },
    });
    expect(observed?.configs).not.toHaveProperty("read_page");
    expect(calls[2]?.body["tools"]).toEqual([
      expect.objectContaining({ name: "browser" }),
    ]);
  });

  it("maps member calls and returns browser_state blocks with toolset_name", async () => {
    const blocks = [
      {
        type: "tool_use",
        id: "u1",
        name: "navigate",
        toolset_name: "browser",
        input: { url: "example.com" },
      },
    ];
    const calls = stubFetch((n) =>
      n === 1 ? claudeReply(blocks, "tool_use") : claudeReply(),
    );
    const provider = claude("claude-opus-5-5");
    const first = await provider.complete(request(go));
    expect(first.toolCalls).toEqual([
      {
        id: "u1",
        name: "browser",
        args: { action: "navigate", url: "example.com" },
      },
    ]);
    const state = {
      type: "browser_state",
      tabs: [
        {
          tab_id: "tab-1",
          title: "E",
          url: "https://example.com/",
          active: true,
        },
      ],
    };
    await provider.complete(
      request([
        ...go,
        {
          role: "assistant",
          content: "",
          toolCalls: first.toolCalls,
          ...(first.providerMetadata && {
            providerMetadata: first.providerMetadata,
          }),
        },
        {
          role: "tool",
          toolCallId: "u1",
          name: "browser",
          content: [
            { type: "text", text: "Navigated to https://example.com/" },
            { type: "text", text: JSON.stringify(state) },
          ],
        },
      ]),
    );
    const messages = calls[1]?.body["messages"] as { content: unknown[] }[];
    expect(messages.at(-1)?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "u1",
        toolset_name: "browser",
        content: [
          { type: "text", text: "Navigated to https://example.com/" },
          state,
        ],
      },
    ]);
  });
});

const html = `<!doctype html><html><head><title>Shop</title></head><body style="margin:0;height:3000px">
<h1>Shop</h1><p>Welcome to the shop</p>
<label for="name">Name</label><input id="name">
<select id="size" aria-label="Size"><option value="s">S</option><option value="m">M</option></select>
<input id="gift" type="checkbox" aria-label="Gift">
<button id="buy" onclick="this.textContent='bought:'+event.shiftKey" style="width:120px;height:40px">Buy</button>
<a id="pop" href="/other" target="_blank">Other</a>
<a id="away" href="https://blocked.example/">Away</a>
<input type="hidden" id="secret">
<button id="gone" onclick="this.remove()">Gone</button>
<div id="far" style="position:absolute;top:2500px">Far</div>
</body></html>`;
let chrome: Chromium;
let server: Server;
let origin: string;
beforeAll(async () => {
  chrome = await chromium.launch();
  server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(
      request.url === "/other" ? "<title>Other</title>Other page" : html,
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}, 30_000);
afterAll(async () => {
  await chrome.close();
  server.close();
});

describe("playwrightBrowser", { timeout: 30_000 }, () => {
  it("reads pages, acts on refs and coordinates, and manages tabs", async () => {
    const context = await chrome.newContext({
      viewport: { width: 800, height: 600 },
    });
    const browser = await playwrightBrowser({
      context,
      allowedDomains: ["127.0.0.1"],
    });
    const page = await context.newPage();
    const run = (action: Record<string, unknown>) =>
      browser.run(action as never, signal) as Promise<Exclude<Content, string>>;
    const textOf = (content: Exclude<Content, string>) =>
      content
        .map((part) => (part.type === "text" ? part.text : "image"))
        .join("\n");
    const navigated = textOf(await run({ action: "navigate", url: origin }));
    expect(navigated).toContain(`Navigated to ${origin}/`);
    expect(navigated).toContain(
      '"state_changes":[{"type":"tab_opened","tab_id":"tab-1"}]',
    );
    const tree = textOf(await run({ action: "read_page" }));
    expect(tree).toContain('heading "Shop" [ref_1]');
    expect(tree).toContain('text "Welcome to the shop"');
    expect(tree).toContain('textbox "Name" [ref_2]');
    expect(tree).not.toContain("secret");
    const interactive = textOf(
      await run({ action: "read_page", filter: "interactive" }),
    );
    expect(interactive).not.toContain("heading");
    expect(textOf(await run({ action: "find", query: "buy" }))).toBe(
      'button "Buy" [ref_5]',
    );
    expect(textOf(await run({ action: "find", query: "zzz" }))).toContain(
      "No elements",
    );
    expect(textOf(await run({ action: "get_page_text" }))).toContain(
      "Welcome to the shop",
    );
    await run({
      action: "form_input",
      target: { type: "ref", ref: "ref_2" },
      value: "Ada",
    });
    await run({
      action: "form_input",
      target: { type: "ref", ref: "ref_3" },
      value: "m",
    });
    await run({
      action: "form_input",
      target: { type: "ref", ref: "ref_4" },
      value: true,
    });
    expect(await page.inputValue("#name")).toBe("Ada");
    expect(await page.inputValue("#size")).toBe("m");
    expect(await page.isChecked("#gift")).toBe(true);
    await run({
      action: "left_click",
      target: { type: "ref", ref: "ref_5" },
      modifiers: "shift",
    });
    expect(await page.textContent("#buy")).toBe("bought:true");
    await run({ action: "left_click", target: { type: "ref", ref: "ref_8" } });
    await expect(
      run({ action: "left_click", target: { type: "ref", ref: "ref_8" } }),
    ).rejects.toThrow("ref_8 is stale or not found");
    await expect(
      run({ action: "scroll_to", target: { type: "ref", ref: "#x" } }),
    ).rejects.toThrow("stale");
    await run({
      action: "scroll",
      target: { type: "coordinate", x: 10, y: 10 },
      scroll_direction: "down",
    });
    await page.waitForFunction(() => window.scrollY === 300);
    await run({ action: "hover", target: { type: "coordinate", x: 5, y: 5 } });
    await run({
      action: "left_click_drag",
      from: { type: "coordinate", x: 1, y: 1 },
      target: { type: "coordinate", x: 9, y: 9 },
    });
    await run({
      action: "left_mouse_down",
      target: { type: "coordinate", x: 2, y: 2 },
    });
    await run({ action: "left_mouse_up" });
    await run({
      action: "mouse_move",
      target: { type: "coordinate", x: 3, y: 3 },
    });
    await run({
      action: "double_click",
      target: { type: "coordinate", x: 3, y: 3 },
    });
    await run({ action: "key", text: "ctrl+a", repeat: 2 });
    await run({ action: "type", text: "x" });
    await run({ action: "hold_key", text: "shift", duration: 0.01 });
    await run({ action: "wait", duration: 0.01 });
    const [shot] = await run({ action: "screenshot" });
    const [zoomed] = await run({ action: "zoom", region: [0, 0, 100, 50] });
    const size = (part: typeof shot) => {
      const png = Buffer.from(
        part?.type === "image" ? part.data : "",
        "base64",
      );
      return [png.readUInt32BE(16), png.readUInt32BE(20)];
    };
    expect(size(shot)).toEqual([800, 600]);
    expect(size(zoomed)).toEqual([100, 50]);
    await run({ action: "scroll_to", target: { type: "ref", ref: "ref_1" } });
    const popup = context.waitForEvent("page");
    const clicked = textOf(
      await run({
        action: "left_click",
        target: { type: "ref", ref: "ref_6" },
      }),
    );
    await popup;
    expect(clicked).toContain("Clicked");
    expect(textOf(await run({ action: "list_tabs" }))).toContain(
      '"tab_id":"tab-2"',
    );
    const switched = JSON.parse(
      textOf(await run({ action: "switch_tab", tab_id: "tab-2" })),
    ) as {
      tabs: { tab_id: string; active: boolean }[];
    };
    expect(switched.tabs.find((tab) => tab.active)?.tab_id).toBe("tab-2");
    const opened = textOf(await run({ action: "new_tab" }));
    expect(opened).toContain('"tab_opened","tab_id":"tab-3"');
    const closed = textOf(await run({ action: "close_tab", tab_id: "tab-3" }));
    expect(closed).not.toContain("tab-3");
    await expect(
      run({ action: "switch_tab", tab_id: "tab-9" }),
    ).rejects.toThrow("tab-9 is not an open tab");
    await expect(
      run({ action: "navigate", url: "file:///etc/passwd" }),
    ).rejects.toThrow("Only http and https");
    await expect(
      run({ action: "navigate", url: "https://blocked.example/" }),
    ).rejects.toThrow("blocked.example is not an allowed domain");
    await expect(run({ action: "read_page", ref: "ref_89" })).rejects.toThrow(
      "stale",
    );
    await context.close();
  });

  it("opens a tab when the context has none", async () => {
    const context = await chrome.newContext();
    const browser = await playwrightBrowser({ context });
    const content = await browser.run({ action: "list_tabs" }, signal);
    expect(JSON.stringify(content)).toContain("tab-1");
    await context.close();
  });
});
