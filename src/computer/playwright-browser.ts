import { randomUUID } from "node:crypto";
import type { BrowserDriver, BrowserTarget } from "../core/browser.js";
import type { ContentPart } from "../core/contracts.js";
import { ActionRefused } from "../core/tool.js";
import {
  allowedHost,
  browserKeys,
  guard,
  holding,
  type BrowserPage,
} from "./playwright.js";
import { clicks, sleep } from "./shared.js";

type Box = { x: number; y: number; width: number; height: number };
type Locator = {
  count(): Promise<number>;
  scrollIntoViewIfNeeded(): Promise<void>;
  boundingBox(): Promise<Box | null>;
  fill(value: string): Promise<void>;
  selectOption(value: string): Promise<unknown>;
  setChecked(checked: boolean): Promise<void>;
};
export type BrowserTab = Pick<
  BrowserPage,
  "mouse" | "keyboard" | "viewportSize"
> & {
  goto(url: string): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  evaluate(script: string): Promise<unknown>;
  locator(selector: string): Locator;
  screenshot(options: {
    type: "png";
    scale: "css";
    clip?: Box;
  }): Promise<Buffer>;
};
export type BrowserContext = {
  newPage(): Promise<BrowserTab>;
  pages(): BrowserTab[];
  on(event: "page", listener: (page: BrowserTab) => void): unknown;
  route: BrowserPage["route"];
};

const store = `(window.__yada || Object.defineProperty(window, "__yada", { value: { next: 0, refs: new Map(), ids: new WeakMap() } }).__yada)`;
const element = `((ref) => { const el = ${store}.refs.get(ref)?.deref(); return el && el.isConnected ? el : null; })`;
const readPage = `(({ filter, depth, ref }) => {
  const state = ${store};
  const interactive = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "tab", "switch", "slider"]);
  const roleOf = (el) => {
    const role = el.getAttribute("role");
    if (role) return role;
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = el.type || "text";
      if (type === "hidden") return "";
      if (type === "checkbox" || type === "radio") return type;
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      return type === "search" ? "searchbox" : "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return "img";
    return "";
  };
  const nameOf = (el) =>
    (el.getAttribute("aria-label") || el.getAttribute("alt") ||
      (el.labels && el.labels[0] ? el.labels[0].innerText : "") ||
      el.getAttribute("placeholder") || el.getAttribute("title") ||
      el.innerText || el.value || "").replace(/\\s+/g, " ").trim().slice(0, 100);
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden";
  };
  const lines = [];
  const walk = (el, level) => {
    if (depth && level > depth) return;
    const role = roleOf(el);
    if (role && visible(el) && (filter !== "interactive" || interactive.has(role))) {
      let id = state.ids.get(el);
      if (!id) {
        id = "ref_" + ++state.next;
        state.ids.set(el, id);
        state.refs.set(id, new WeakRef(el));
      }
      lines.push("  ".repeat(level) + role + ' "' + nameOf(el) + '" [' + id + "]");
    } else if (!role && filter !== "interactive" && visible(el)) {
      const own = [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join(" ").replace(/\\s+/g, " ").trim();
      if (own) lines.push("  ".repeat(level) + 'text "' + own.slice(0, 200) + '"');
    }
    for (const child of el.children) walk(child, level + (role ? 1 : 0));
  };
  const root = ref ? ${element}(ref) : document.body;
  if (!root) return null;
  walk(root, 0);
  return lines.join("\\n").slice(0, 50000);
})`;

const text = (value: string): ContentPart => ({ type: "text", text: value });
const refused = (message: string) => new ActionRefused(message);
const stale = (ref: string) =>
  refused(
    `${ref} is stale or not found on the current page. Re-read the page to get fresh references.`,
  );

export async function playwrightBrowser(options: {
  context: BrowserContext;
  allowedDomains?: readonly string[];
}): Promise<BrowserDriver> {
  const { context, allowedDomains } = options;
  if (allowedDomains) await context.route("**/*", guard(allowedDomains));
  const tabs = new Map<string, BrowserTab>();
  const changes: { type: "tab_opened"; tab_id: string }[] = [];
  let opened = 0;
  let active = "";
  const register = (page: BrowserTab) => {
    const known = [...tabs].find(([, tab]) => tab === page)?.[0];
    if (known) return known;
    const id = `tab-${String(++opened)}`;
    tabs.set(id, page);
    changes.push({ type: "tab_opened", tab_id: id });
    return id;
  };
  for (const page of context.pages()) active = register(page);
  changes.length = 0;
  context.on("page", register);
  const state = async (): Promise<ContentPart> => {
    for (const [id, tab] of tabs) if (tab.isClosed()) tabs.delete(id);
    if (!tabs.has(active)) active = [...tabs.keys()].at(-1) ?? "";
    const list = await Promise.all(
      [...tabs].map(async ([id, tab]) => ({
        tab_id: id,
        title: await tab.title(),
        url: tab.url(),
        active: id === active,
      })),
    );
    return text(
      JSON.stringify({
        type: "browser_state",
        tabs: list,
        ...(changes.length && { state_changes: changes.splice(0) }),
      }),
    );
  };
  const tabOf = async (id?: string) => {
    if (!tabs.has(active))
      active = [...tabs.keys()].at(-1) ?? register(await context.newPage());
    const tab = tabs.get(id ?? active);
    if (!tab || tab.isClosed())
      throw refused(`${id ?? active} is not an open tab.`);
    return tab;
  };
  const stay = async (tab: BrowserTab) => {
    const url = tab.url();
    if (!allowedDomains || allowedHost(url, allowedDomains)) return;
    await tab.goto("about:blank");
    throw refused(
      `Navigation refused. ${URL.canParse(url) ? new URL(url).hostname : url} is not an allowed domain.`,
    );
  };
  const locate = async (tab: BrowserTab, ref: string) => {
    if (!/^ref_\d+$/.test(ref)) throw stale(ref);
    const nonce = randomUUID();
    const selector = `[data-yada-target="${nonce}"]`;
    const found = await tab.evaluate(
      `((el) => { if (!el) return false; el.setAttribute("data-yada-target", "${nonce}"); return true; })(${element}(${JSON.stringify(ref)}))`,
    );
    const locator = tab.locator(selector);
    if (found !== true || (await locator.count()) !== 1) throw stale(ref);
    return { locator, selector };
  };
  const point = async (tab: BrowserTab, target: BrowserTarget) => {
    if (target.type === "coordinate") return [target.x, target.y] as const;
    const { locator } = await locate(tab, target.ref);
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) throw stale(target.ref);
    return [box.x + box.width / 2, box.y + box.height / 2] as const;
  };
  const image = (data: Buffer): ContentPart => ({
    type: "image",
    mimeType: "image/png",
    data: data.toString("base64"),
  });
  const read = async (
    tab: BrowserTab,
    args: {
      filter?: string | undefined;
      depth?: number | undefined;
      ref?: string | undefined;
    },
  ) => {
    if (args.ref !== undefined && !/^ref_\d+$/.test(args.ref))
      throw stale(args.ref);
    const result = await tab.evaluate(`${readPage}(${JSON.stringify(args)})`);
    if (typeof result !== "string") throw stale(args.ref ?? "");
    return result;
  };
  return {
    run: async (action, signal) => {
      if (action.action === "new_tab") {
        active = register(await context.newPage());
        return [await state()];
      }
      if (action.action === "list_tabs") return [await state()];
      const tab = await tabOf(action.tab_id);
      await stay(tab);
      const done = async (message: string) =>
        changes.length ? [text(message), await state()] : [text(message)];
      switch (action.action) {
        case "navigate": {
          const url = /^([a-z][a-z\d+.-]*:\/\/|about:)/i.test(action.url)
            ? action.url
            : `https://${action.url}`;
          if (!URL.canParse(url))
            throw refused(`Navigation refused. ${action.url} is not a URL.`);
          if (!/^https?:$/.test(new URL(url).protocol))
            throw refused(
              "Navigation refused. Only http and https URLs are allowed.",
            );
          if (allowedDomains && !allowedHost(url, allowedDomains))
            throw refused(
              `Navigation refused. ${new URL(url).hostname} is not an allowed domain.`,
            );
          await tab.goto(url);
          await stay(tab);
          return [text(`Navigated to ${tab.url()}`), await state()];
        }
        case "screenshot":
          return [image(await tab.screenshot({ type: "png", scale: "css" }))];
        case "zoom": {
          const [x0, y0, x1, y1] = action.region;
          return [
            image(
              await tab.screenshot({
                type: "png",
                scale: "css",
                clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
              }),
            ),
          ];
        }
        case "left_click":
        case "right_click":
        case "middle_click":
        case "double_click":
        case "triple_click": {
          const [button, clickCount] = clicks[action.action];
          const [x, y] = await point(tab, action.target);
          await holding(tab.keyboard, action.modifiers, () =>
            tab.mouse.click(x, y, { button, clickCount }),
          );
          return done("Clicked");
        }
        case "hover":
        case "mouse_move":
          await tab.mouse.move(...(await point(tab, action.target)));
          return done("Moved");
        case "left_click_drag":
          await tab.mouse.move(...(await point(tab, action.from)));
          await tab.mouse.down();
          await tab.mouse.move(...(await point(tab, action.target)), {
            steps: 10,
          });
          await tab.mouse.up();
          return done("Dragged");
        case "left_mouse_down":
        case "left_mouse_up":
          if (action.target)
            await tab.mouse.move(...(await point(tab, action.target)));
          await (action.action === "left_mouse_down"
            ? tab.mouse.down()
            : tab.mouse.up());
          return done("OK");
        case "scroll": {
          if (action.target)
            await tab.mouse.move(...(await point(tab, action.target)));
          const step = (action.scroll_amount ?? 3) * 100;
          const [dx, dy] = (
            {
              up: [0, -step],
              down: [0, step],
              left: [-step, 0],
              right: [step, 0],
            } as const
          )[action.scroll_direction];
          await tab.mouse.wheel(dx, dy);
          return done("Scrolled");
        }
        case "scroll_to":
          await (
            await locate(tab, action.target.ref)
          ).locator.scrollIntoViewIfNeeded();
          return done("Scrolled");
        case "type":
          await tab.keyboard.type(action.text);
          return done("Typed");
        case "key":
          for (let n = action.repeat ?? 1; n > 0; n--)
            await tab.keyboard.press(browserKeys(action.text));
          return done("Pressed");
        case "hold_key":
          await holding(tab.keyboard, action.text, () =>
            sleep(action.duration, signal),
          );
          return done("Held");
        case "wait":
          await sleep(action.duration, signal);
          return done("Waited");
        case "read_page":
          return [text(await read(tab, action))];
        case "find": {
          const query = action.query.toLowerCase();
          const lines = (await read(tab, {}))
            .split("\n")
            .filter((line) => line.toLowerCase().includes(query))
            .slice(0, 20)
            .map((line) => line.trim());
          return [
            text(lines.join("\n") || `No elements match "${action.query}".`),
          ];
        }
        case "get_page_text":
          return [
            text(
              String(
                await tab.evaluate("document.body.innerText.slice(0, 50000)"),
              ),
            ),
          ];
        case "form_input": {
          const { locator, selector } = await locate(tab, action.target.ref);
          const kind = await tab.evaluate(
            `(el => el.tagName === "SELECT" ? "select" : ["checkbox", "radio"].includes(el.type) ? "check" : "fill")(document.querySelector(${JSON.stringify(selector)}))`,
          );
          if (kind === "select")
            await locator.selectOption(String(action.value));
          else if (kind === "check")
            await locator.setChecked(Boolean(action.value));
          else await locator.fill(String(action.value));
          return done("Set");
        }
        case "switch_tab":
          await tab.bringToFront();
          active = action.tab_id;
          return [await state()];
        case "close_tab":
          await tab.close();
          tabs.delete(action.tab_id);
          return [await state()];
      }
    },
  };
}
