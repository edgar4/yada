import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import {
  defineYadaWidget,
  type YadaWidget,
  type WidgetRunDetail,
} from "../src/widget/index.js";
import type { BrowserClient } from "../src/client/index.js";

declare global {
  interface Window {
    configureTestWidget: (widget: YadaWidget) => void;
    createTestClient: (baseUrl: string) => BrowserClient;
    finishedOperations: number;
    sanitizeModule: typeof import("../src/widget/sanitize.js");
  }
}

const malicious = '<img src=x onerror="globalThis.compromised=true">';
const reply = `**Done** with \`code\`\n\n- ${malicious}`;
const queued = { version: 1, sequence: 1, type: "queued", at: 1 };
const waiting = {
  version: 1,
  sequence: 2,
  type: "awaiting_approval",
  at: 1,
  approvalId: "action",
  text: malicious,
};
const fresh = () => ({
  decision: undefined as boolean | undefined,
  decisionBody: "",
  failureCode: undefined as string | undefined,
  steered: [] as string[],
  finished: undefined as "completed" | "cancelled" | undefined,
  rememberDisabled: false,
  runReadFailure: false,
  steerConflict: undefined as "completed" | "cancelled" | undefined,
  steerLost: false,
  unconsumed: [] as { id: string; input: string; consumed: boolean }[],
  cancelRequested: false,
  reconnectOnce: false,
  deltaMode: false,
  createFailure: false,
  decisionFailure: false,
  cancelFailure: false,
  operationMode: undefined as "hold" | "terminal" | undefined,
  heldOperation: undefined as ServerResponse | undefined,
  holdRun: false,
  redirectTargetHits: 0,
  heldRun: undefined as ServerResponse | undefined,
  connections: 0,
  closed: 0,
  cursors: [] as string[],
  inputs: [] as string[],
  computer: undefined as string | undefined,
});
let state = fresh();
const operationResponse = () => state.heldOperation;
const streams = new Set<ServerResponse>();
const finish = (type: string, extra: object = {}) => {
  for (const response of streams)
    response.end(
      `${JSON.stringify({ version: 1, sequence: 3, type, at: 1, text: reply, ...extra })}\n`,
    );
  streams.clear();
};
const html = `<!doctype html><html lang="en"><head><title>Widget test</title><style>
body { background:#f4f5f8; } button { background:rgb(255,0,0)!important; } textarea { display:none!important; }
.retail { --yada-accent:#1d4ed8; --yada-radius:18px; max-width:560px; }
.console { --yada-accent:#be185d; --yada-radius:0px; --yada-font:16px/1.5 monospace; max-width:560px; }
</style><script type="importmap">{"imports":{"zod":"/node_modules/zod/index.js"}}</script></head>
<body><main><h1>Host application</h1><div class="retail"><yada-chat></yada-chat></div><div class="console"><yada-chat></yada-chat></div></main>
<script type="module">import { BrowserClient } from '/src/client/index.js'; import { defineYadaWidget } from '/src/widget/index.js'; import * as sanitizeModule from '/src/widget/sanitize.js'; window.sanitizeModule = sanitizeModule;
defineYadaWidget(); defineYadaWidget();
window.finishedOperations = 0;
window.createTestClient = baseUrl => {
  const client = new BrowserClient({baseUrl,reconnectDelayMs:5,maxRetries:1});
  for (const method of ['cancel','decide']) {
    const call = client[method].bind(client);
    client[method] = async (...args) => { try { await call(...args); } finally { window.finishedOperations++; } };
  }
  return client;
};
window.configureTestWidget = widget => widget.configure({client:window.createTestClient(location.origin+'/api'),conversationId:'chat',profileId:'support'});
for (const widget of document.querySelectorAll('yada-chat')) window.configureTestWidget(widget);
</script></body></html>`;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/") {
    response.setHeader("content-type", "text/html");
    response.end(html);
    return;
  }
  if (url.pathname.startsWith("/redirect/")) {
    response.writeHead(302, { location: "/api/redirect-target" });
    response.end();
    return;
  }
  if (url.pathname === "/api/redirect-target") state.redirectTargetHits++;
  if (url.pathname.startsWith("/api/")) {
    response.setHeader("content-type", "application/json");
    if (request.method === "POST" && url.pathname.endsWith("/runs")) {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        state.inputs.push(body);
        if (state.createFailure) {
          response.writeHead(503);
          response.end("{}");
          return;
        }
        const input: unknown = JSON.parse(body);
        response.writeHead(202);
        response.end(
          JSON.stringify({
            ...(input as Record<string, unknown>),
            createdAt: 1,
            updatedAt: 1,
            status: "queued",
            cancelRequested: false,
            history: [],
            events: [queued],
          }),
        );
      });
    } else if (url.pathname.endsWith("/events")) {
      state.connections++;
      state.cursors.push(url.searchParams.get("after") ?? "0");
      response.setHeader("content-type", "application/x-ndjson");
      if (state.failureCode) {
        response.end(
          `${JSON.stringify(queued)}\n${JSON.stringify({ version: 1, sequence: 2, type: "failed", at: 1, code: state.failureCode })}\n`,
        );
        return;
      }
      if (state.reconnectOnce) {
        state.reconnectOnce = false;
        response.end(`${JSON.stringify(queued)}\n`);
        return;
      }
      if (state.deltaMode)
        response.write(
          [
            queued,
            { version: 1, sequence: 1, type: "text_delta", at: 1, text: "Hel" },
            {
              version: 1,
              sequence: 1,
              type: "text_delta",
              at: 1,
              text: "lo **there**",
            },
          ]
            .map((event) => `${JSON.stringify(event)}\n`)
            .join(""),
        );
      else
        response.write(
          `${JSON.stringify(queued)}\n${JSON.stringify(waiting)}\n`,
        );
      streams.add(response);
      response.on("close", () => {
        state.closed++;
        streams.delete(response);
      });
    } else if (url.pathname.endsWith("/messages")) {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        state.steered.push(body);
        if (state.steerLost) {
          response.destroy();
          return;
        }
        if (state.steerConflict) {
          state.finished = state.steerConflict;
          response.writeHead(409);
          response.end("{}");
          return;
        }
        response.writeHead(202);
        response.end("{}");
      });
    } else if (url.pathname.endsWith("/decision")) {
      if (state.decisionFailure) {
        response.writeHead(409);
        response.end("{}");
        return;
      }
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        state.decisionBody = body;
        state.decision = (JSON.parse(body) as { approved: boolean }).approved;
        if (state.operationMode) {
          state.heldOperation = response;
          if (state.operationMode === "terminal") finish("completed");
          return;
        }
        response.end("{}");
        finish("completed");
      });
    } else if (url.pathname.endsWith("/cancel")) {
      if (state.cancelFailure) {
        response.writeHead(503);
        response.end("{}");
        return;
      }
      state.cancelRequested = true;
      if (state.operationMode) {
        state.heldOperation = response;
        if (state.operationMode === "terminal") finish("cancelled");
        return;
      }
      response.end("{}");
      finish("cancelled");
    } else if (url.pathname.endsWith("/screen")) {
      if (!state.computer) {
        response.writeHead(404);
        response.end("{}");
        return;
      }
      response.setHeader("content-type", "image/svg+xml");
      response.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#ccc"/></svg>',
      );
    } else if (url.pathname.endsWith("/approvals/action")) {
      response.end(
        JSON.stringify({
          id: "action",
          preview: state.computer
            ? JSON.stringify({
                message: state.computer,
                requestedSchema: { type: "object", properties: {} },
              })
            : malicious,
          status: "pending",
          expiresAt: Date.now() + 60_000,
          ...(state.rememberDisabled ? { remember: [] } : {}),
        }),
      );
    } else {
      if (state.holdRun) {
        state.heldRun = response;
        return;
      }
      if (state.runReadFailure) {
        response.writeHead(400);
        response.end("{}");
        return;
      }
      response.end(
        JSON.stringify({
          id: "run",
          profileId: "support",
          input: "Hello",
          createdAt: 1,
          updatedAt: 1,
          status: state.finished ?? "awaiting_approval",
          cancelRequested: false,
          history: [],
          steering: state.unconsumed,
          events: state.finished
            ? [
                queued,
                waiting,
                { version: 1, sequence: 3, type: state.finished, at: 1 },
              ]
            : [queued, waiting],
        }),
      );
    }
    return;
  }
  const file = resolve(
    url.pathname.startsWith("/node_modules/")
      ? `.${url.pathname}`
      : `.${url.pathname.replace(/\.js$/, ".ts")}`,
  );
  void readFile(file, "utf8")
    .then((source) => {
      response.setHeader("content-type", "application/javascript");
      response.end(
        file.endsWith(".ts")
          ? ts.transpileModule(source, {
              compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.ESNext,
              },
            }).outputText
          : source,
      );
    })
    .catch(() => {
      response.writeHead(404);
      response.end();
    });
});
let browser: Browser;
let origin: string;
const open = async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page
    .locator("yada-chat")
    .first()
    .getByRole("button", { name: "Send", exact: true })
    .waitFor();
  return page;
};
const start = async (page: Page) => {
  const widget = page.locator("yada-chat").first();
  await widget.getByRole("textbox", { name: "Message" }).fill("Hello");
  await widget.getByRole("button", { name: "Send", exact: true }).click();
  return widget;
};

beforeAll(async () => {
  defineYadaWidget();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing server address");
  origin = `http://127.0.0.1:${String(address.port)}`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser.close();
  for (const response of streams) response.destroy();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
});
afterEach(async () => {
  state.heldOperation?.destroy();
  state.heldRun?.destroy();
  for (const context of browser.contexts()) await context.close();
});
beforeEach(() => {
  state = fresh();
});

describe("browser widget", () => {
  it("renders streamed text and tool activity, then replaces it with the final answer", async () => {
    state.deltaMode = true;
    const page = await open();
    const widget = await start(page);
    const assistant = widget.locator(".assistant");
    await expect.poll(() => assistant.textContent()).toBe("Hello there");
    expect(await assistant.locator("strong").textContent()).toBe("there");
    expect(await widget.locator(".typing").isHidden()).toBe(true);
    for (const response of streams)
      response.write(
        `${JSON.stringify({ version: 1, sequence: 2, type: "tool_started", at: 1, tool: "lookup" })}\n`,
      );
    await expect
      .poll(() => widget.getByRole("status").textContent())
      .toBe("Running lookup");
    expect(await assistant.count()).toBe(0);
    finish("completed");
    await expect.poll(() => assistant.count()).toBe(1);
    expect(await assistant.locator("strong").first().textContent()).toBe(
      "Done",
    );
  });
  it("follows a streaming reply only while the reader is at the bottom", async () => {
    state.deltaMode = true;
    const page = await open();
    const widget = await start(page);
    const assistant = widget.locator(".assistant");
    await expect.poll(() => assistant.textContent()).toBe("Hello there");
    const delta = (text: string) => {
      for (const response of streams)
        response.write(
          `${JSON.stringify({ version: 1, sequence: 2, type: "text_delta", at: 1, text })}\n`,
        );
    };
    const log = widget.locator(".log");
    const offset = () =>
      log.evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight,
      );
    delta("\n\n" + "line\n\n".repeat(60));
    await expect
      .poll(() => assistant.textContent().then((text) => text?.length))
      .toBeGreaterThan(200);
    await expect.poll(offset).toBeLessThan(24);
    await log.evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.waitForTimeout(100);
    delta("tail");
    await expect
      .poll(() =>
        assistant.textContent().then((text) => text?.endsWith("tail")),
      )
      .toBe(true);
    expect(await log.evaluate((element) => element.scrollTop)).toBeLessThan(24);
  });
  it("links cited sources and only http(s) Markdown links", async () => {
    const page = await open();
    const widget = await start(page);
    await expect.poll(() => streams.size).toBeGreaterThan(0);
    finish("completed", {
      text: "See snake_case [A](https://a.example/a_b) and [[2]](https://w.example/Foo_(bar)) and [x](javascript:alert(1))",
      sources: [
        { url: "https://a.example/", title: "A" },
        { url: "https://b.example/path", title: "" },
      ],
    });
    const sources = widget.getByRole("list", { name: "Sources" });
    await expect.poll(() => sources.count()).toBe(1);
    const assistant = widget.locator(".assistant").last();
    expect(
      await assistant
        .locator("p a")
        .evaluateAll((links) =>
          links.map((link) => [link.getAttribute("href"), link.textContent]),
        ),
    ).toEqual([
      ["https://a.example/a_b", "A"],
      ["https://w.example/Foo_(bar)", "[2]"],
    ]);
    expect(
      await sources
        .getByRole("link")
        .evaluateAll((links) =>
          links.map((link) => [
            link.getAttribute("href"),
            link.textContent,
            link.getAttribute("rel"),
          ]),
        ),
    ).toEqual([
      ["https://a.example/", "A", "noopener noreferrer"],
      ["https://b.example/path", "b.example", "noopener noreferrer"],
    ]);
  });
  it("isolates two host themes and passes accessibility checks before and during approval", async () => {
    const page = await open();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    const buttons = page
      .locator("yada-chat")
      .getByRole("button", { name: "Send", exact: true });
    expect(
      await buttons.evaluateAll((nodes) =>
        nodes.map((node) => [
          getComputedStyle(node).backgroundColor,
          getComputedStyle(node).borderRadius,
        ]),
      ),
    ).toEqual([
      ["rgb(29, 78, 216)", "18px"],
      ["rgb(190, 24, 93)", "0px"],
    ]);
    await page
      .locator("yada-chat")
      .first()
      .getByRole("textbox", { name: "Message" })
      .focus();
    await page.keyboard.type("Hello");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const widget = page.locator("yada-chat").first();
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(await widget.getByRole("textbox").isDisabled()).toBe(false);
    expect(
      await widget
        .getByRole("button", { name: "Approve action" })
        .evaluate(
          (node) => node === (node.getRootNode() as ShadowRoot).activeElement,
        ),
    ).toBe(true);
    expect(await widget.getByRole("log").getAttribute("aria-live")).toBe(
      "polite",
    );
    expect(await widget.locator("pre").textContent()).toBe(malicious);
    expect(await widget.locator("img").count()).toBe(0);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.keyboard.press("Enter");
    await widget
      .getByRole("button", { name: "Send", exact: true })
      .waitFor({ state: "visible" });
    await page.waitForFunction(
      () =>
        !document
          .querySelector("yada-chat")
          ?.shadowRoot?.querySelector("textarea")?.disabled,
    );
    expect(state.decision).toBe(true);
    const log = widget.getByRole("log");
    expect(await log.locator(".assistant strong").last().textContent()).toBe(
      "Done",
    );
    expect(await log.locator(".assistant code").last().textContent()).toBe(
      "code",
    );
    expect(await log.locator(".assistant li").last().textContent()).toBe(
      malicious,
    );
    expect(await widget.locator("img").count()).toBe(0);
    expect(
      await page.evaluate(
        () => Reflect.get(globalThis, "compromised") as unknown,
      ),
    ).toBeUndefined();
    await page.close();
  });

  it("requires explicit decline and exposes cancellation without cancelling on disconnect", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Decline action" }).click();
    await expect
      .poll(() => widget.getByRole("status").textContent())
      .toBe("completed");
    expect(state.decision).toBe(false);
    await widget.getByRole("textbox").fill("Second");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await page.evaluate(() => {
      document.querySelector("yada-chat")?.remove();
    });
    await expect.poll(() => state.closed).toBeGreaterThan(0);
    expect(state.cancelRequested).toBe(false);
    await page.close();
    const next = await open();
    const other = await start(next);
    await other.getByRole("button", { name: "Cancel run" }).click();
    await expect.poll(() => state.cancelRequested).toBe(true);
    await expect
      .poll(() => other.getByRole("status").textContent())
      .toBe("cancelled");
    await next.close();
  });

  it.each([
    ["timeout", "The run took too long and was stopped."],
    ["limit", "The run stopped after reaching its usage limit."],
    ["unknown_code", "The run failed."],
  ])("shows a visible error when a run fails with %s", async (code, text) => {
    state.failureCode = code;
    const page = await open();
    const widget = await start(page);
    await expect.poll(() => widget.getByRole("alert").textContent()).toBe(text);
    expect(await widget.getByRole("textbox").isDisabled()).toBe(false);
    await page.close();
  });

  it("applies label overrides and adopts styles without a style element", async () => {
    const page = await open();
    const widget = page.locator("yada-chat").first();
    await page.evaluate(() => {
      const element = document.querySelector<YadaWidget>("yada-chat");
      element?.configure({
        client: window.createTestClient(location.origin + "/api"),
        conversationId: "chat",
        profileId: "support",
        labels: { title: "Assistent", send: "Senden", placeholder: "Frage" },
      });
    });
    await widget.getByRole("button", { name: "Senden", exact: true }).waitFor();
    expect(await widget.locator("h2").textContent()).toBe("Assistent");
    expect(await widget.getByRole("textbox").getAttribute("placeholder")).toBe(
      "Frage",
    );
    expect(
      await widget.evaluate((node) => ({
        sheets: node.shadowRoot?.adoptedStyleSheets.length,
        styles: node.shadowRoot?.querySelectorAll("style").length,
      })),
    ).toEqual({ sheets: 1, styles: 0 });
    await page.close();
  });

  it.each([
    `Allow the computer actions ${JSON.stringify([{ action: "left_click_drag", start_coordinate: [50, 25], coordinate: [100, 50] }])}? Then "coordinate":[180,90]`,
    `Allow the browser action ${JSON.stringify({ action: "left_click_drag", from: { type: "coordinate", x: 50, y: 25 }, target: { type: "coordinate", x: 100, y: 50 } })}?`,
  ])(
    "shows the screen with the action targets marked for %s",
    async (message) => {
      const page = await open();
      state.computer = message;
      const widget = await start(page);
      const screen = widget.getByRole("img", {
        name: "Screen before the action, with its target marked",
      });
      await screen.waitFor();
      expect(
        await widget
          .locator(".approval-target")
          .evaluateAll((targets) =>
            targets.map((target) => [
              (target as HTMLElement).style.left,
              (target as HTMLElement).style.top,
            ]),
          ),
      ).toEqual([
        ["25%", "25%"],
        ["50%", "50%"],
      ]);
      await page.close();
    },
  );

  it("steers an active run and remembers an approval only when checked", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill("Actually, use blue");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    expect(JSON.parse(state.steered[0] ?? "{}")).toMatchObject({
      input: "Actually, use blue",
    });
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain("Actually, use blue");
    expect(await widget.getByRole("textbox").inputValue()).toBe("");
    const remember = widget.getByRole("checkbox", {
      name: "Remember this approval for this run",
    });
    expect(await remember.isChecked()).toBe(false);
    await remember.check();
    await widget.getByRole("button", { name: "Approve action" }).click();
    await expect.poll(() => state.decisionBody).not.toBe("");
    expect(JSON.parse(state.decisionBody)).toEqual({
      approved: true,
      remember: "run",
    });
    await page.close();
  });

  it.each([
    ["completed", 2, ""],
    ["cancelled", 1, "One more thing"],
  ] as const)(
    "handles a steering conflict on a %s run without losing the message",
    async (status, runs, prompt) => {
      const page = await open();
      const widget = await start(page);
      await widget.getByRole("button", { name: "Approve action" }).waitFor();
      state.steerConflict = status;
      await widget.getByRole("textbox").fill("One more thing");
      await widget.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(() => state.inputs.length).toBe(runs);
      await expect
        .poll(() => widget.getByRole("textbox").inputValue())
        .toBe(prompt);
      expect(await widget.locator(".error").textContent()).not.toContain(
        "Could not send",
      );
      if (runs === 2)
        expect(JSON.parse(state.inputs[1] ?? "{}")).toMatchObject({
          input: "One more thing",
        });
      expect(
        await widget.locator(".user", { hasText: "One more thing" }).count(),
      ).toBe(runs - 1);
      await page.close();
    },
  );

  it("retries a message with the same id when the response was lost", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    state.steerLost = true;
    await widget.getByRole("textbox").fill("Once only");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .poll(() => widget.locator(".error").textContent(), { timeout: 30_000 })
      .toContain("Could not send");
    state.steerLost = false;
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => widget.getByRole("textbox").inputValue()).toBe("");
    const ids = state.steered.map(
      (body) => (JSON.parse(body) as { id: string }).id,
    );
    expect(new Set(ids).size).toBe(1);
    expect(
      await widget.locator(".user", { hasText: "Once only" }).count(),
    ).toBe(1);
    await page.close();
  });

  it("resends an accepted message the finished run never consumed", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill("Too late");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain("Too late");
    const { id } = JSON.parse(state.steered[0] ?? "{}") as { id: string };
    state.unconsumed = [{ id, input: "Too late", consumed: false }];
    state.finished = "completed";
    finish("completed");
    await expect.poll(() => state.inputs.length).toBe(2);
    expect(JSON.parse(state.inputs[1] ?? "{}")).toMatchObject({
      input: "Too late",
    });
    expect(await widget.locator(".user", { hasText: "Too late" }).count()).toBe(
      1,
    );
    await page.close();
  });

  it.each([
    ["completed", 2, ""],
    ["cancelled", 1, "First\n\nSecond"],
  ] as const)(
    "keeps an unread message when a later one conflicts on a %s run",
    async (status, runs, prompt) => {
      const page = await open();
      const widget = await start(page);
      await widget.getByRole("button", { name: "Approve action" }).waitFor();
      await widget.getByRole("textbox").fill("First");
      await widget.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(() => state.steered.length).toBe(1);
      await expect
        .poll(() => widget.locator(".user").last().textContent())
        .toContain("First");
      const { id } = JSON.parse(state.steered[0] ?? "{}") as { id: string };
      state.unconsumed = [{ id, input: "First", consumed: false }];
      state.steerConflict = status;
      await widget.getByRole("textbox").fill("Second");
      await widget.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(() => state.inputs.length).toBe(runs);
      await expect
        .poll(() => widget.getByRole("textbox").inputValue())
        .toBe(prompt);
      if (runs === 2)
        expect(JSON.parse(state.inputs[1] ?? "{}")).toMatchObject({
          input: "First\n\nSecond",
        });
      else expect(await widget.getByRole("textbox").isDisabled()).toBe(false);
      await page.close();
    },
  );

  it("restores unread messages to the draft when together they are too long to resend", async () => {
    const page = await open();
    const widget = await start(page);
    const first = "a".repeat(20_000);
    const second = "b".repeat(20_000);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill(first);
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain(first);
    const { id } = JSON.parse(state.steered[0] ?? "{}") as { id: string };
    state.unconsumed = [{ id, input: first, consumed: false }];
    state.steerConflict = "completed";
    await widget.getByRole("textbox").fill(second);
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await widget.getByRole("alert").getByText("too long").waitFor();
    expect(await widget.getByRole("textbox").inputValue()).toBe(
      `${first}\n\n${second}`,
    );
    expect(state.inputs).toHaveLength(1);
    await page.close();
  });

  it("recovers an unread message when the element is moved as the run ends", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill("Too late");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain("Too late");
    const { id } = JSON.parse(state.steered[0] ?? "{}") as { id: string };
    state.unconsumed = [{ id, input: "Too late", consumed: false }];
    state.finished = "cancelled";
    await page.evaluate(() => {
      const element = document.querySelector("yada-chat");
      element?.addEventListener(
        "yada-run-end",
        () => {
          const parent = element.parentElement;
          element.remove();
          setTimeout(() => parent?.append(element), 50);
        },
        { once: true },
      );
    });
    finish("cancelled");
    await expect
      .poll(() => widget.getByRole("textbox").inputValue())
      .toBe("Too late");
    expect(await widget.getByRole("textbox").isDisabled()).toBe(false);
    await page.close();
  });

  it("restores an unconsumed message ahead of a draft after a cancelled run", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill("Too late");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain("Too late");
    const { id } = JSON.parse(state.steered[0] ?? "{}") as { id: string };
    state.unconsumed = [{ id, input: "Too late", consumed: false }];
    state.finished = "cancelled";
    await widget.getByRole("textbox").fill("My draft");
    finish("cancelled");
    await expect
      .poll(() => widget.getByRole("textbox").inputValue())
      .toBe("Too late\n\nMy draft");
    expect(state.inputs).toHaveLength(1);
    await page.close();
  });

  it("keeps the text and does not report a lost connection when the final read fails", async () => {
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    await widget.getByRole("textbox").fill("Too late");
    await widget.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => state.steered.length).toBe(1);
    await expect
      .poll(() => widget.locator(".user").last().textContent())
      .toContain("Too late");
    state.runReadFailure = true;
    finish("completed");
    await expect
      .poll(() => widget.getByRole("textbox").inputValue(), { timeout: 15_000 })
      .toBe("Too late");
    expect(
      await widget.getByRole("button", { name: "Reconnect" }).isVisible(),
    ).toBe(false);
    await page.close();
  });

  it("hides the remember checkbox when the service disallows it", async () => {
    state.rememberDisabled = true;
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(await widget.getByRole("checkbox").isVisible()).toBe(false);
    await widget.getByRole("button", { name: "Approve action" }).click();
    await expect.poll(() => state.decisionBody).toBe('{"approved":true}');
    await page.close();
  });

  it("replays from the cursor across transport interruption and element reconnection", async () => {
    state.reconnectOnce = true;
    const page = await open();
    const widget = await start(page);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(state.cursors.slice(0, 2)).toEqual(["0", "1"]);
    expect(
      await widget
        .getByRole("log")
        .getByText(malicious, { exact: true })
        .count(),
    ).toBe(1);
    await page.evaluate(() => {
      const widget = document.querySelector("yada-chat");
      widget?.remove();
      if (widget) document.querySelector(".retail")?.append(widget);
    });
    await expect.poll(() => state.connections).toBe(3);
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(state.cursors.at(-1)).toBe("2");
    expect(
      await widget
        .getByRole("log")
        .getByText(malicious, { exact: true })
        .count(),
    ).toBe(1);
    await widget.getByRole("button", { name: "Decline action" }).click();
    await page.close();
  });

  it("restores a host-persisted run into a fresh element", async () => {
    const page = await open();
    await page.evaluate(async () => {
      const widget = document.querySelector<YadaWidget>("yada-chat");
      await widget?.resume("saved-run");
    });
    const widget = page.locator("yada-chat").first();
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(state.inputs).toHaveLength(0);
    expect(
      await widget
        .getByRole("log")
        .getByText("You: Hello", { exact: true })
        .count(),
    ).toBe(1);
    await widget.getByRole("button", { name: "Decline action" }).click();
    await page.close();
  });

  it("emits yada-run-end once when a resumed run finishes", async () => {
    const page = await open();
    await page.evaluate(async () => {
      document.addEventListener("yada-run-end", (event) => {
        const ends: unknown[] = JSON.parse(
          sessionStorage.getItem("ends") ?? "[]",
        ) as unknown[];
        ends.push((event as CustomEvent).detail);
        sessionStorage.setItem("ends", JSON.stringify(ends));
      });
      await document.querySelector<YadaWidget>("yada-chat")?.resume("run");
    });
    const widget = page.locator("yada-chat").first();
    await widget.getByRole("button", { name: "Approve action" }).click();
    const ends = () =>
      page.evaluate(() => sessionStorage.getItem("ends") ?? "[]");
    await expect.poll(ends).not.toBe("[]");
    expect(JSON.parse(await ends())).toEqual([
      {
        conversationId: expect.any(String) as string,
        runId: "run",
        status: "completed",
      },
    ]);
    await page.close();
  });

  it("retries failed creation with the same id and reports failed decisions and cancellation", async () => {
    state.createFailure = true;
    const page = await open();
    await page.evaluate(() => {
      document.addEventListener("yada-run", (event) => {
        sessionStorage.setItem(
          "run",
          JSON.stringify((event as CustomEvent<WidgetRunDetail>).detail),
        );
      });
    });
    const widget = await start(page);
    await widget
      .getByRole("button", { name: "Reconnect", exact: true })
      .waitFor();
    expect(state.inputs).toHaveLength(2);
    state.createFailure = false;
    await widget
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    await widget.getByRole("button", { name: "Approve action" }).waitFor();
    expect(new Set(state.inputs).size).toBe(1);
    const saved: unknown = JSON.parse(
      await page.evaluate(() => sessionStorage.getItem("run") ?? "null"),
    );
    expect(saved).toEqual({
      conversationId: "chat",
      runId: (JSON.parse(state.inputs[0] ?? "null") as { id: string }).id,
    });
    state.decisionFailure = true;
    await widget.getByRole("button", { name: "Approve action" }).click();
    await expect
      .poll(async () => widget.getByRole("alert").textContent())
      .toContain("Approval decision failed");
    state.cancelFailure = true;
    await widget.getByRole("button", { name: "Cancel run" }).click();
    await expect
      .poll(async () => widget.getByRole("alert").textContent())
      .toContain("Cancellation failed");
    await page.close();
  });
  it("keeps a newly configured run isolated from stale decision and cancellation callbacks", async () => {
    for (const operation of ["Cancel run", "Approve action"]) {
      state.operationMode = "hold";
      state.heldOperation = undefined;
      const page = await open();
      const widget = await start(page);
      await widget.getByRole("button", { name: "Approve action" }).waitFor();
      await widget.getByRole("button", { name: operation }).click();
      await expect.poll(() => state.heldOperation !== undefined).toBe(true);
      await page.evaluate(() => {
        const widget = document.querySelector<YadaWidget>("yada-chat");
        if (!widget) throw new Error("Missing widget");
        window.configureTestWidget(widget);
        const input = widget.shadowRoot?.querySelector("textarea");
        if (input) input.value = "New conversation";
        widget.shadowRoot
          ?.querySelector<HTMLButtonElement>('button[type="submit"]')
          ?.click();
      });
      await widget.getByRole("button", { name: "Approve action" }).waitFor();
      expect(await widget.getByRole("alert").textContent()).toBe("");
      expect(await widget.getByRole("status").textContent()).toBe(
        "awaiting approval",
      );
      expect(
        await widget.getByRole("button", { name: "Cancel run" }).isDisabled(),
      ).toBe(false);
      operationResponse()?.end("{}");
      await page.close();
    }
  });

  it.each(
    ["Cancel run", "Approve action"].flatMap((operation) =>
      [200, 409].map((status) => ({ operation, status })),
    ),
  )(
    "preserves terminal state when $operation settles with HTTP $status",
    async ({ operation, status }) => {
      state.operationMode = "terminal";
      const page = await open();
      const widget = await start(page);
      await widget.getByRole("button", { name: "Approve action" }).waitFor();
      await widget.getByRole("button", { name: operation }).click();
      const terminal = operation === "Cancel run" ? "cancelled" : "completed";
      await expect
        .poll(async () => widget.getByRole("status").textContent())
        .toBe(terminal);
      const response = operationResponse();
      if (!response) throw new Error("Missing held response");
      const settled = page.waitForResponse((response) =>
        response
          .url()
          .endsWith(operation === "Cancel run" ? "/cancel" : "/decision"),
      );
      response.writeHead(status);
      response.end("{}");
      expect((await settled).status()).toBe(status);
      await page.waitForFunction(() => window.finishedOperations > 0);
      expect(await widget.getByRole("status").textContent()).toBe(terminal);
      expect(await widget.getByRole("alert").textContent()).toBe(
        operation === "Cancel run" ? "The run was cancelled." : "",
      );
      expect(await widget.getByRole("textbox").isDisabled()).toBe(false);
      await page.close();
    },
  );

  it("rejects API redirects without following their target", async () => {
    const page = await open();
    expect(
      await page.evaluate(() =>
        window
          .createTestClient(location.origin + "/redirect")
          .getRun("chat", "run")
          .then(
            () => false,
            () => true,
          ),
      ),
    ).toBe(true);
    expect(state.redirectTargetHits).toBe(0);
    await page.close();
  });

  it("disables submission while a saved run loads and recovers on loading errors", async () => {
    state.holdRun = true;
    const page = await open();
    const widget = page.locator("yada-chat").first();
    await page.evaluate(() => {
      const widget = document.querySelector<YadaWidget>("yada-chat");
      void widget?.resume("saved-run").catch(() => undefined);
    });
    await expect.poll(() => state.heldRun !== undefined).toBe(true);
    expect(await widget.getByRole("textbox").isDisabled()).toBe(true);
    expect(
      await widget
        .getByRole("button", { name: "Send", exact: true })
        .isDisabled(),
    ).toBe(true);
    expect(
      await widget.getByRole("button", { name: "Cancel run" }).isVisible(),
    ).toBe(false);
    state.heldRun?.writeHead(503);
    state.heldRun?.end("{}");
    await expect
      .poll(async () => widget.getByRole("textbox").isDisabled())
      .toBe(false);
    expect(await widget.getByRole("alert").textContent()).toBe(
      "Could not load the saved run.",
    );
    expect(state.inputs).toHaveLength(0);
    await page.close();
  });
});

describe("sanitize", () => {
  it("accepts only safe URL schemes", async () => {
    const page = await open();
    const results = await page.evaluate(() => {
      const { safeUrl } = window.sanitizeModule;
      return [
        "https://a.example/x",
        "mailto:a@b.c",
        "/relative",
        "javascript:alert(1)",
        " java\tscript:alert(1)",
        "data:text/html;base64,AAAA",
        "data:image/png;base64,AAAA",
        "vbscript:x",
      ].map((url) => safeUrl(url));
    });
    expect(results).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      true,
      false,
    ]);
  });

  it("keeps an allowlist of tags and attributes", async () => {
    const page = await open();
    const out = await page.evaluate(() => {
      const { sanitize } = window.sanitizeModule;
      const root = document.createElement("div");
      root.innerHTML =
        '<p style="position:fixed" class="k" onclick="x()" data-a="1">hi</p>' +
        '<form action="/x"><input name="a"></form><button formaction="/y" type="submit" disabled>go</button>' +
        '<svg><circle r="1"/></svg><a href="javascript:x()" target="_blank">l</a>' +
        '<img src="https://a.example/i.png" srcset="x" alt="i"><textarea></textarea>';
      const clean = sanitize(root);
      return {
        html: clean?.outerHTML,
        script: sanitize(document.createElement("script")) ?? null,
      };
    });
    expect(out.html).toBe(
      '<div><p class="k" data-a="1">hi</p><button disabled="" type="button">go</button>' +
        '<a target="_blank" rel="noopener noreferrer">l</a><img src="https://a.example/i.png" alt="i"></div>',
    );
    expect(out.script).toBeNull();
  });
});
