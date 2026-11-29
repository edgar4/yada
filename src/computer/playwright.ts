import type { Computer, Point } from "../core/computer.js";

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

const names: Record<string, string> = {
  ctrl: "Control",
  control: "Control",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  cmd: "Meta",
  command: "Meta",
  super: "Meta",
  meta: "Meta",
  win: "Meta",
  return: "Enter",
  enter: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "Space",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  page_up: "PageUp",
  pagedown: "PageDown",
  page_down: "PageDown",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
};
const keyName = (key: string) =>
  names[key.toLowerCase()] ??
  (/^f\d{1,2}$/i.test(key) ? key.toUpperCase() : key);
export const browserKeys = (combo: string) =>
  combo
    .split("+")
    .map((key) => keyName(key.trim()))
    .join("+");

export const allowedHost = (url: string, domains: readonly string[]) => {
  const { protocol, hostname } = new URL(url);
  return (
    !["http:", "https:"].includes(protocol) ||
    domains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    )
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
  const holding = async (
    keys: string | undefined,
    act: () => Promise<void>,
  ) => {
    const held = keys ? browserKeys(keys).split("+") : [];
    for (const key of held) await page.keyboard.down(key);
    try {
      await act();
    } finally {
      for (const key of held.reverse()) await page.keyboard.up(key);
    }
  };
  const viewport = () => {
    const size = page.viewportSize();
    if (!size) throw new Error("The page needs a fixed viewport");
    return size;
  };
  const clicks = {
    left_click: ["left", 1],
    right_click: ["right", 1],
    middle_click: ["middle", 1],
    double_click: ["left", 2],
    triple_click: ["left", 3],
  } as const;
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
    act: async (action) => {
      switch (action.action) {
        case "left_click":
        case "right_click":
        case "middle_click":
        case "double_click":
        case "triple_click": {
          const [button, clickCount] = clicks[action.action];
          await move(action.coordinate);
          await holding(action.text, () =>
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
          await holding(action.text, () => page.mouse.wheel(dx, dy));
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
          await holding(
            action.text,
            () =>
              new Promise((resolve) =>
                setTimeout(resolve, action.duration * 1000),
              ),
          );
          return;
      }
    },
  };
}
