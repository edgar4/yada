import { z } from "zod";
import { Suspended } from "./action.js";
import { ComputerRefused, type ComputerMode } from "./computer.js";
import type { Content, Identity, ReadTool, ToolRun } from "./contracts.js";
import { InvalidArguments } from "./tool.js";

const pixel = z.number().int().nonnegative();
const target = z.union([
  z.object({ type: z.literal("coordinate"), x: pixel, y: pixel }),
  z.object({ type: z.literal("ref"), ref: z.string().min(1) }),
]);
const ref = z.object({ type: z.literal("ref"), ref: z.string().min(1) });
const seconds = z.number().min(0).max(30);
const tab = { tab_id: z.string().min(1).optional() };
const member = <S extends z.ZodRawShape>(shape: S) =>
  z.object(tab).extend(shape);
const pointer = <A extends string>(action: A) =>
  member({
    action: z.literal(action),
    target,
    modifiers: z.string().min(1).optional(),
  });
const members = [
  member({ action: z.literal("navigate"), url: z.string().min(1) }),
  member({ action: z.literal("screenshot") }),
  member({
    action: z.literal("zoom"),
    region: z.tuple([pixel, pixel, pixel, pixel]),
  }),
  pointer("left_click"),
  pointer("right_click"),
  pointer("middle_click"),
  pointer("double_click"),
  pointer("triple_click"),
  member({ action: z.literal("hover"), target }),
  member({ action: z.literal("left_click_drag"), from: target, target }),
  member({ action: z.literal("left_mouse_down"), target: target.optional() }),
  member({ action: z.literal("left_mouse_up"), target: target.optional() }),
  member({ action: z.literal("mouse_move"), target }),
  member({
    action: z.literal("scroll"),
    target: target.optional(),
    scroll_direction: z.enum(["up", "down", "left", "right"]),
    scroll_amount: z.number().int().min(1).max(10).optional(),
  }),
  member({ action: z.literal("scroll_to"), target: ref }),
  member({ action: z.literal("type"), text: z.string().min(1) }),
  member({
    action: z.literal("key"),
    text: z.string().min(1),
    repeat: z.number().int().min(1).max(100).optional(),
  }),
  member({
    action: z.literal("hold_key"),
    text: z.string().min(1),
    duration: seconds,
  }),
  member({ action: z.literal("wait"), duration: seconds }),
  member({
    action: z.literal("read_page"),
    filter: z.enum(["interactive", "all"]).optional(),
    depth: z.number().int().positive().optional(),
    ref: z.string().min(1).optional(),
  }),
  member({ action: z.literal("find"), query: z.string().min(1) }),
  member({ action: z.literal("get_page_text") }),
  member({
    action: z.literal("form_input"),
    target: ref,
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
  member({ action: z.literal("new_tab") }),
  member({ action: z.literal("list_tabs") }),
  member({ action: z.literal("switch_tab"), tab_id: z.string().min(1) }),
  member({ action: z.literal("close_tab"), tab_id: z.string().min(1) }),
] as const;
const actionSchema = z.discriminatedUnion("action", members);
export const browserActions = members.map(
  (schema) => schema.shape.action.value,
);
export type BrowserAction = z.output<typeof actionSchema>;
export type BrowserTarget = z.output<typeof target>;
const observing = new Set<string>([
  "screenshot",
  "zoom",
  "wait",
  "read_page",
  "find",
  "get_page_text",
  "list_tabs",
]);

export interface Browser {
  run: (action: BrowserAction, signal: AbortSignal) => Promise<Content>;
}

const denied = (message: string) =>
  JSON.stringify({ error: "denied", message });

export function browserTool(options: {
  browser: Browser;
  authorize: (identity: Identity) => Promise<boolean>;
  mode?: ComputerMode;
  name?: string;
  description?: string;
}): ReadTool {
  const mode = options.mode ?? "ask";
  const available = browserActions.filter(
    (name) => mode !== "observe" || observing.has(name),
  );
  const parameters = z.strictObject({
    action: z.enum(available),
    tab_id: z.string().optional(),
    url: z.string().optional(),
    region: z.array(pixel).length(4).optional(),
    target: target
      .optional()
      .describe(
        "A ref from read_page or find, or a coordinate in screenshot pixels",
      ),
    from: target.optional().describe("Where left_click_drag starts"),
    modifiers: z
      .string()
      .optional()
      .describe("Keys held during a click, such as shift or ctrl+shift"),
    scroll_direction: z.enum(["up", "down", "left", "right"]).optional(),
    scroll_amount: z.number().int().min(1).max(10).optional(),
    text: z
      .string()
      .optional()
      .describe("Text to type or a key combination such as ctrl+a"),
    repeat: z.number().int().min(1).max(100).optional(),
    duration: seconds.optional(),
    filter: z.enum(["interactive", "all"]).optional(),
    depth: z.number().int().positive().optional(),
    ref: z.string().optional(),
    query: z.string().optional(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  });
  return {
    effect: "read",
    stateful: true,
    spec: {
      native: "browser",
      name: options.name ?? "browser",
      description:
        options.description ??
        "Use a web browser. Read the page with read_page or find and act on its refs; use screenshots and coordinates for canvas, video or cross-origin frames.",
      parameters: z.toJSONSchema(parameters),
    },
    authorize: options.authorize,
    async execute(args, _identity, signal, run?: ToolRun): Promise<Content> {
      const parsed = actionSchema.safeParse(args);
      if (!parsed.success)
        throw new InvalidArguments(
          parsed.error.issues
            .map(
              (issue) =>
                `${issue.path.join(".") || "(root)"}: ${issue.message}`,
            )
            .join("; "),
        );
      const action = parsed.data;
      if (!available.includes(action.action))
        throw new InvalidArguments(
          `action: "${action.action}" is not available`,
        );
      if (mode === "ask" && !observing.has(action.action)) {
        if (!run?.ask) {
          run?.fail?.();
          return denied("Approval is not available in this run.");
        }
        const answer = await run.ask({
          message: `Allow the browser action ${JSON.stringify(action)}?`,
          requestedSchema: { type: "object", properties: {} },
        });
        if ("approvalId" in answer) throw new Suspended(answer);
        if (answer.action !== "accept") {
          run.fail?.();
          return denied("The user declined this action.");
        }
      }
      try {
        return await options.browser.run(action, signal);
      } catch (failure) {
        if (!(failure instanceof ComputerRefused)) throw failure;
        run?.fail?.();
        return failure.message;
      }
    },
  };
}
