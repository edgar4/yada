import { describe, expect, it } from "vitest";
import {
  ActionRefused,
  computerTool,
  createFakeComputer,
  createFakeProvider,
  run,
} from "../src/index.js";
import type { ActionExecutor } from "../src/core/action.js";
import type {
  Ask,
  ComputerMode,
  ProviderResult,
  RunCheckpoint,
  ToolCall,
} from "../src/index.js";

const answer: ProviderResult = {
  content: "Done",
  toolCalls: [],
  finishReason: "stop",
};
const batch = (...args: Record<string, unknown>[]): ProviderResult => ({
  content: "",
  toolCalls: args.map((call, index) => ({
    id: `c${String(index + 1)}`,
    name: "computer",
    args: call,
  })),
  finishReason: "tool_calls",
});
const allow = () => Promise.resolve(true);
const executor = (ask?: Ask): ActionExecutor =>
  Object.assign(() => Promise.resolve("unused"), ask ? { ask: () => ask } : {});

function setup(
  first: ProviderResult,
  options: {
    mode?: ComputerMode;
    width?: number;
    height?: number;
    ask?: Ask;
    checkpoint?: RunCheckpoint;
  } = {},
) {
  const computer = createFakeComputer({
    width: options.width ?? 2560,
    height: options.height ?? 1600,
  });
  const saved: RunCheckpoint[] = [];
  const execute = () =>
    run({
      provider: createFakeProvider((_r, call) =>
        call === 1 && !options.checkpoint ? first : answer,
      ),
      tools: [
        computerTool({
          computer,
          authorize: allow,
          mode: options.mode ?? "auto",
        }),
      ],
      identity: { actorId: "actor", tenantId: "tenant" },
      input: "go",
      system: "s",
      signal: new AbortController().signal,
      persist: (checkpoint) => {
        saved.push(checkpoint);
        return Promise.resolve();
      },
      ...(options.mode === "ask" || options.ask
        ? { executeWrite: executor(options.ask) }
        : {}),
      ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    });
  const results = () =>
    (saved.at(-1)?.messages ?? []).flatMap((turn) =>
      turn.role === "tool" ? [turn.content] : [],
    );
  return { computer, execute, saved, results };
}

describe("computer tool", () => {
  it("scales screenshots and maps coordinates to the screen", async () => {
    const s = setup(
      batch(
        { action: "screenshot" },
        { action: "left_click", coordinate: [100, 50] },
        {
          action: "left_click_drag",
          start_coordinate: [0, 0],
          coordinate: [1279, 799],
        },
        { action: "zoom", region: [0, 0, 640, 400] },
        { action: "cursor_position" },
      ),
    );
    expect(await s.execute()).toEqual({ status: "completed", text: "Done" });
    expect(s.computer.screenshots).toEqual([
      { width: 1280, height: 800 },
      { width: 1280, height: 800 },
    ]);
    expect(s.computer.actions).toEqual([
      { action: "left_click", coordinate: [200, 100] },
      {
        action: "left_click_drag",
        start_coordinate: [0, 0],
        coordinate: [2558, 1598],
      },
    ]);
    const results = s.results();
    expect(results[0]).toMatchObject([{ type: "image" }]);
    expect(results.slice(1, 3)).toEqual(["OK", "OK"]);
    expect(results[4]).toBe("[1279,799]");
  });

  it("keeps small screens at their own size", async () => {
    const s = setup(batch({ action: "left_click", coordinate: [10, 20] }), {
      width: 800,
      height: 600,
    });
    await s.execute();
    expect(s.computer.actions).toEqual([
      { action: "left_click", coordinate: [10, 20] },
    ]);
  });

  it("rejects coordinates outside the screenshot and skips the rest of the batch", async () => {
    const s = setup(
      batch(
        { action: "left_click", coordinate: [1280, 10] },
        { action: "type", text: "hello" },
      ),
    );
    await s.execute();
    expect(s.computer.actions).toEqual([]);
    const [rejected, skipped] = s.results();
    expect(JSON.parse(rejected as string)).toMatchObject({
      error: "invalid_arguments",
    });
    expect(JSON.parse(skipped as string)).toMatchObject({
      error: "not_executed",
    });
  });

  it("offers only observing actions in observe mode", async () => {
    const tool = computerTool({
      computer: createFakeComputer(),
      authorize: allow,
      mode: "observe",
    });
    const schema = tool.spec.parameters as {
      properties: { action: { enum: string[] } };
    };
    expect(schema.properties.action.enum).toEqual([
      "screenshot",
      "zoom",
      "cursor_position",
      "wait",
    ]);
    const s = setup(batch({ action: "type", text: "x" }), { mode: "observe" });
    await s.execute();
    expect(s.computer.actions).toEqual([]);
    expect(JSON.parse(s.results()[0] as string)).toMatchObject({
      error: "invalid_arguments",
    });
  });

  it("does not repeat an action that was interrupted", async () => {
    const call: ToolCall = {
      id: "c1",
      name: "computer",
      args: { action: "type", text: "pay" },
    };
    const s = setup(answer, {
      checkpoint: {
        version: 1,
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: "", toolCalls: [call] },
        ],
        pending: [call],
        started: ["c1"],
        rounds: 1,
        calls: 0,
      },
    });
    expect(await s.execute()).toEqual({ status: "completed", text: "Done" });
    expect(s.computer.actions).toEqual([]);
    expect(JSON.parse(s.results()[0] as string)).toMatchObject({
      error: "interrupted",
    });
    expect(s.saved.at(-1)?.started).toBeUndefined();
  });

  it("asks before acting in ask mode", async () => {
    const asked: string[] = [];
    const accept: Ask = (request) => {
      asked.push(request.message);
      return Promise.resolve({ action: "accept", content: {} });
    };
    const s = setup(
      batch({ action: "screenshot" }, { action: "type", text: "hi" }),
      { mode: "ask", ask: accept },
    );
    await s.execute();
    expect(asked).toEqual([
      'Allow the computer action {"action":"type","text":"hi"}?',
    ]);
    expect(s.computer.actions).toEqual([{ action: "type", text: "hi" }]);
  });

  it("returns a denial when the user declines or approval is unavailable", async () => {
    const decline: Ask = () => Promise.resolve({ action: "decline" });
    const declined = setup(batch({ action: "type", text: "hi" }), {
      mode: "ask",
      ask: decline,
    });
    await declined.execute();
    expect(JSON.parse(declined.results()[0] as string)).toEqual({
      error: "denied",
      message: "The user declined this action.",
    });
    const unavailable = setup(batch({ action: "type", text: "hi" }), {
      mode: "ask",
    });
    await unavailable.execute();
    expect(unavailable.computer.actions).toEqual([]);
    expect(JSON.parse(unavailable.results()[0] as string)).toMatchObject({
      error: "denied",
    });
  });

  it("suspends for approval without marking the action as started", async () => {
    const pending: Ask = () =>
      Promise.resolve({ status: "awaiting_approval", approvalId: "a1" });
    const s = setup(batch({ action: "type", text: "hi" }), {
      mode: "ask",
      ask: pending,
    });
    expect(await s.execute()).toEqual({
      status: "awaiting_approval",
      approvalId: "a1",
    });
    expect(s.computer.actions).toEqual([]);
    const last = s.saved.at(-1);
    expect(last?.pending).toHaveLength(1);
    expect(last?.started).toBeUndefined();
  });
  it("validates a whole batch before running any of it", async () => {
    const s = setup(
      batch({
        actions: [
          { action: "type", text: "a" },
          { action: "left_click", coordinate: [5000, 1] },
        ],
      }),
    );
    await s.execute();
    expect(s.computer.actions).toEqual([]);
    const [result] = s.results() as [{ type: string; text?: string }[]];
    expect(result.map((part) => part.type)).toEqual(["text", "image"]);
    expect(JSON.parse(result[0]?.text ?? "")).toMatchObject({
      error: "invalid_arguments",
      message: expect.stringContaining("actions[1]: [5000, 1]") as string,
    });
  });

  it("stops a batch at a refused action and names it", async () => {
    const s = setup(
      batch({
        actions: [
          { action: "type", text: "a" },
          { action: "type", text: "b" },
          { action: "type", text: "c" },
        ],
      }),
    );
    const act = s.computer.act;
    s.computer.act = (action, signal) =>
      action.action === "type" && action.text === "b"
        ? Promise.reject(new ActionRefused("Not allowed"))
        : act(action, signal);
    await s.execute();
    expect(s.computer.actions).toEqual([{ action: "type", text: "a" }]);
    const [result] = s.results() as [{ type: string; text?: string }[]];
    expect(JSON.parse(result[0]?.text ?? "")).toEqual({
      error: "refused",
      message: "actions[1]: Not allowed",
    });
  });

  it("asks once per batch, and only when it changes something", async () => {
    const asked: string[] = [];
    const accept: Ask = (request) => {
      asked.push(request.message);
      return Promise.resolve({ action: "accept", content: {} });
    };
    const s = setup(
      batch(
        { actions: [] },
        { actions: [{ action: "wait", duration: 0.01 }] },
        {
          actions: [
            { action: "type", text: "a" },
            { action: "type", text: "b" },
          ],
        },
      ),
      { mode: "ask", ask: accept },
    );
    await s.execute();
    expect(asked).toHaveLength(1);
    expect(s.computer.actions).toHaveLength(2);
    expect(s.results().map((content) => (content as unknown[]).length)).toEqual(
      [1, 1, 1],
    );
  });

  it("reports a failing driver inside a batch", async () => {
    const s = setup(batch({ actions: [{ action: "type", text: "a" }] }));
    s.computer.act = () => Promise.reject(new Error("xdotool missing"));
    await s.execute();
    const [result] = s.results() as [{ type: string; text?: string }[]];
    expect(JSON.parse(result[0]?.text ?? "")).toEqual({
      error: "tool_failed",
      message: "The action failed",
    });
  });
});
