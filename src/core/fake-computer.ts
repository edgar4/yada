import type {
  Computer,
  Point,
  ScreenAction,
  Screenshot,
  Size,
} from "./computer.js";

const blank: Screenshot = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
};

export function createFakeComputer(
  options: { width?: number; height?: number; screens?: Screenshot[] } = {},
): Computer & { actions: ScreenAction[]; screenshots: Size[] } {
  const size = { width: options.width ?? 1280, height: options.height ?? 800 };
  const actions: ScreenAction[] = [];
  const screenshots: Size[] = [];
  let cursor: Point = [0, 0];
  const next = () =>
    options.screens?.[(screenshots.length - 1) % options.screens.length] ??
    blank;
  return {
    actions,
    screenshots,
    size: () => Promise.resolve(size),
    screenshot: (requested) => {
      screenshots.push(requested);
      return Promise.resolve(next());
    },
    zoom: (_region, requested) => {
      screenshots.push(requested);
      return Promise.resolve(next());
    },
    cursorPosition: () => Promise.resolve(cursor),
    act: (action) => {
      actions.push(action);
      if ("coordinate" in action && action.coordinate)
        cursor = action.coordinate;
      return Promise.resolve();
    },
  };
}
