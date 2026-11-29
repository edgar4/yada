import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { computerTool, playwrightComputer } from "../src/index.js";
import type { Content } from "../src/index.js";

const html = `<!doctype html><html><body style="margin:0;font:16px sans-serif"
  onkeydown="this.dataset.key=(event.ctrlKey?'ctrl+':'')+event.key">
<input id="name" style="position:absolute;left:20px;top:20px;width:200px;height:30px">
<button id="go" style="position:absolute;left:20px;top:80px;width:100px;height:40px"
  onclick="this.textContent='clicked:'+event.detail+':'+event.shiftKey">Go</button>
<div id="box" style="position:absolute;left:300px;top:20px;width:200px;height:100px;overflow:auto"
  onscroll="document.title=this.scrollTop"><div style="height:2000px"></div></div>
<div id="menu" style="position:absolute;left:20px;top:150px;width:100px;height:40px"
  oncontextmenu="event.preventDefault();this.textContent='menu'">Menu</div>
<a id="away" href="https://blocked.example/" style="position:absolute;left:20px;top:220px">Away</a>
</body></html>`;
const identity = { actorId: "a", tenantId: "t" };
const signal = AbortSignal.timeout(20_000);
let browser: Browser;
let server: Server;
let origin: string;

beforeAll(async () => {
  browser = await chromium.launch();
  server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(html);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}, 30_000);
afterAll(async () => {
  await browser.close();
  server.close();
});

async function setup(viewport = { width: 1280, height: 720 }) {
  const page = await browser.newPage({ viewport });
  const computer = await playwrightComputer({
    page,
    allowedDomains: ["127.0.0.1"],
  });
  await page.goto(origin);
  const tool = computerTool({
    computer,
    authorize: () => Promise.resolve(true),
    mode: "auto",
  });
  const act = (args: Record<string, unknown>): Promise<Content> =>
    tool.execute(args, identity, signal);
  return { page, act };
}
const text = (page: Page, selector: string) => page.textContent(selector);

describe("playwright computer", { timeout: 30_000 }, () => {
  it("clicks, types, presses keys and scrolls", async () => {
    const { page, act } = await setup();
    await act({ action: "left_click", coordinate: [50, 35] });
    await act({ action: "type", text: "Ada" });
    await act({ action: "key", text: "BackSpace", repeat: 2 });
    expect(await page.inputValue("#name")).toBe("A");
    await act({ action: "key", text: "ctrl+s" });
    expect(await page.getAttribute("body", "data-key")).toBe("ctrl+s");
    await act({ action: "key", text: "Return" });
    expect(await page.getAttribute("body", "data-key")).toBe("Enter");
    await act({ action: "triple_click", coordinate: [50, 100] });
    expect(await text(page, "#go")).toBe("clicked:3:false");
    await act({ action: "left_click", coordinate: [50, 100], text: "shift" });
    expect(await text(page, "#go")).toBe("clicked:1:true");
    await act({ action: "right_click", coordinate: [50, 170] });
    expect(await text(page, "#menu")).toBe("menu");
    await act({
      action: "scroll",
      coordinate: [400, 70],
      scroll_direction: "down",
      scroll_amount: 3,
    });
    await page.waitForFunction(() => document.title === "300");
    expect(await act({ action: "cursor_position" })).toBe("[400,70]");
    await act({
      action: "left_click_drag",
      start_coordinate: [30, 30],
      coordinate: [200, 30],
    });
    await act({ action: "mouse_move", coordinate: [10, 10] });
    await act({ action: "left_mouse_down" });
    await act({ action: "left_mouse_up" });
    await act({ action: "hold_key", text: "shift", duration: 0.01 });
    const [image] = (await act({ action: "screenshot" })) as unknown as [
      { mimeType: string; data: string },
    ];
    expect(image.mimeType).toBe("image/png");
    const png = Buffer.from(image.data, "base64");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 720]);
    await page.close();
  });

  it("blocks navigation outside the allowed domains", async () => {
    const { page, act } = await setup();
    const failed = page.waitForEvent("requestfailed");
    await act({ action: "left_click", coordinate: [30, 228] });
    const request = await failed;
    expect(request.url()).toBe("https://blocked.example/");
    expect(request.failure()?.errorText).toBe("net::ERR_BLOCKED_BY_CLIENT");
    await page.close();
  });

  it("fails clearly when the viewport is larger than the screenshot", async () => {
    const { page, act } = await setup({ width: 1600, height: 900 });
    await expect(act({ action: "screenshot" })).rejects.toThrow(
      "Set the viewport to 1280x720",
    );
    await page.close();
  });
});
