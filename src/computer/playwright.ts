import type { Computer, Point } from "../core/computer.js";
import { clicks, parseKeys, sleep } from "./shared.js";

type Button = "left" | "right" | "middle";
export type BrowserPage = {
  mouse: {
    click(
      x: number,
      y: number,
      options?: { button?: Button; clickCount?: number },
    ): Promise<void>;
    move(x: number, y: number, options?: { steps?: number }): Promise<void>;
    down(options?: { button?: Button }): Promise<void>;
    up(options?: { button?: Button }): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  keyboard: {
    type(text: string): Promise<void>;
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
  viewportSize(): { width: number; height: number } | null;
  screenshot(options: { type: "png"; scale: "css" }): Promise<Buffer>;
  route(
    url: string,
    handler: (
      route: {
        continue(): Promise<void>;
        abort(code?: string): Promise<void>;
      },
      request: { url(): string; isNavigationRequest(): boolean },
    ) => Promise<void>,
  ): Promise<unknown>;
};

export const browserKeys = (combo: string) =>
  parseKeys(combo)
    .map((key) => key.playwright)
    .join("+");
export async function holding(
  keyboard: BrowserPage["keyboard"],
  keys: string | undefined,
  act: () => Promise<void>,
) {
  const held = keys ? browserKeys(keys).split("+") : [];
  for (const key of held) await keyboard.down(key);
  try {
    await act();
  } finally {
    for (const key of held.reverse()) await keyboard.up(key);
  }
}

export const allowedHost = (url: string, domains: readonly string[]) => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  if (protocol === "about:") return true;
  return (
    ["http:", "https:"].includes(protocol) &&
    domains.some((entry) => {
      const domain = entry.toLowerCase();
      return hostname === domain || hostname.endsWith(`.${domain}`);
    })
  );
};
export const guard =
  (domains: readonly string[]): Parameters<BrowserPage["route"]>[1] =>
  (route, request) =>
    !request.isNavigationRequest() || allowedHost(request.url(), domains)
      ? route.continue()
      : route.abort("blockedbyclient");

export async function playwrightComputer(options: {
  page: BrowserPage;
  allowedDomains?: readonly string[];
}): Promise<Computer> {
  const { page, allowedDomains } = options;
  if (allowedDomains) await page.route("**/*", guard(allowedDomains));
  let cursor: Point = [0, 0];
  const move = async (point: Point | undefined) => {
    if (!point) return;
    cursor = point;
    await page.mouse.move(...point);
  };
  const viewport = () => {
    const size = page.viewportSize();
    if (!size) throw new Error("The page needs a fixed viewport");
    return size;
  };
  return {
    size: () => Promise.resolve(viewport()),
    screenshot: async (size) => {
      const { width, height } = viewport();
      if (size.width !== width || size.height !== height)
        throw new Error(
          `Set the viewport to ${String(size.width)}x${String(size.height)} or raise maxLongEdge; screenshots are not resized`,
        );
      const image = await page.screenshot({ type: "png", scale: "css" });
      return {
        type: "image",
        mimeType: "image/png",
        data: image.toString("base64"),
      };
    },
    cursorPosition: () => Promise.resolve(cursor),
    act: async (action, signal) => {
      switch (action.action) {
        case "left_click":
        case "right_click":
        case "middle_click":
        case "double_click":
        case "triple_click": {
          const [button, clickCount] = clicks[action.action];
          await move(action.coordinate);
          await holding(page.keyboard, action.text, () =>
            page.mouse.click(...cursor, { button, clickCount }),
          );
          return;
        }
        case "left_click_drag":
          await move(action.start_coordinate);
          await page.mouse.down();
          cursor = action.coordinate;
          await page.mouse.move(...cursor, { steps: 10 });
          await page.mouse.up();
          return;
        case "mouse_move":
          await move(action.coordinate);
          return;
        case "left_mouse_down":
          await page.mouse.down();
          return;
        case "left_mouse_up":
          await page.mouse.up();
          return;
        case "scroll": {
          await move(action.coordinate);
          const step = action.scroll_amount * 100;
          const [dx, dy] = (
            {
              up: [0, -step],
              down: [0, step],
              left: [-step, 0],
              right: [step, 0],
            } as const
          )[action.scroll_direction];
          await holding(page.keyboard, action.text, () =>
            page.mouse.wheel(dx, dy),
          );
          return;
        }
        case "type":
          await page.keyboard.type(action.text);
          return;
        case "key":
          for (let n = action.repeat ?? 1; n > 0; n--)
            await page.keyboard.press(browserKeys(action.text));
          return;
        case "hold_key":
          await holding(page.keyboard, action.text, () =>
            sleep(action.duration, signal),
          );
          return;
      }
    },
  };
}
