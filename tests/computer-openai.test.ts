import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computerTool,
  createFakeComputer,
  createProvider,
  run,
} from "../src/index.js";
import type { Ask } from "../src/index.js";
import { responsesReply, stubFetch } from "./helpers/http.js";
afterEach(() => vi.unstubAllGlobals());

const computerCall = (checks: object[] = [], actions?: object[]) => ({
  type: "computer_call",
  id: "cu_1",
  call_id: "call_1",
  status: "completed",
  pending_safety_checks: checks,
  actions: actions ?? [
    { type: "click", button: "left", x: 10.4, y: 20, keys: ["SHIFT"] },
    { type: "click", button: "wheel", x: 1, y: 2 },
    { type: "click", button: "back", x: 0, y: 0 },
    { type: "double_click", x: 3, y: 4, keys: null },
    {
      type: "drag",
      path: [
        { x: 1, y: 1 },
        { x: 5, y: 5 },
        { x: 9, y: 9 },
      ],
    },
    { type: "drag", path: [] },
    { type: "move", x: 7, y: 8 },
    { type: "scroll", x: 50, y: 60, scroll_x: 0, scroll_y: 250 },
    { type: "scroll", x: 50, y: 60, scroll_x: -400, scroll_y: 0, keys: [] },
    { type: "scroll", x: 0, y: 0, scroll_x: 0, scroll_y: 0 },
    { type: "keypress", keys: ["CTRL", "A"] },
    { type: "keypress", keys: ["ENTER"] },
    { type: "keypress", keys: [] },
    { type: "type", text: "hello" },
    { type: "type", text: "" },
    { type: "screenshot" },
  ],
});
const message = {
  type: "message",
  id: "m",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Done", annotations: [] }],
};

function setup(
  model: string,
  checks: object[] = [],
  ask?: Ask,
  mode: "auto" | "ask" = "auto",
  actions?: object[],
) {
  const calls = stubFetch((n) =>
    n === 1
      ? responsesReply([computerCall(checks, actions)])
      : responsesReply([message]),
  );
  const computer = createFakeComputer();
  const execute = () =>
    run({
      provider: createProvider({
        provider: "openai",
        apiKey: "k",
        model,
        serverTools: [],
      }),
      tools: [
        computerTool({
          computer,
          authorize: () => Promise.resolve(true),
          mode,
        }),
      ],
      identity: { actorId: "a", tenantId: "t" },
      input: "Go",
      system: "s",
      signal: AbortSignal.timeout(5000),
      ...(ask && {
        executeWrite: Object.assign(() => Promise.resolve(""), {
          ask: () => ask,
        }),
      }),
    });
  return { calls, computer, execute };
}
type Input = { type?: string; role?: string; content?: unknown }[];

describe("openai computer tool", () => {
  it("declares the native tool and runs each computer_call as one batch", async () => {
    const s = setup("gpt-6.2-sol");
    expect(await s.execute()).toEqual({ status: "completed", text: "Done" });
    expect(s.calls[0]?.body["tools"]).toEqual([{ type: "computer" }]);
    expect(s.computer.actions).toEqual([
      { action: "left_click", coordinate: [10, 20], text: "shift" },
      { action: "middle_click", coordinate: [1, 2] },
      { action: "key", text: "alt+Left" },
      { action: "double_click", coordinate: [3, 4] },
      {
        action: "left_click_drag",
        start_coordinate: [1, 1],
        coordinate: [9, 9],
      },
      { action: "mouse_move", coordinate: [7, 8] },
      {
        action: "scroll",
        coordinate: [50, 60],
        scroll_direction: "down",
        scroll_amount: 3,
      },
      {
        action: "scroll",
        coordinate: [50, 60],
        scroll_direction: "left",
        scroll_amount: 4,
      },
      { action: "key", text: "ctrl+a" },
      { action: "key", text: "Return" },
      { action: "type", text: "hello" },
    ]);
    expect(s.computer.screenshots).toHaveLength(1);
    const input = s.calls[1]?.body["input"] as Input;
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      "user",
      "computer_call",
      "computer_call_output",
    ]);
    expect(input[1]).toMatchObject({ call_id: "call_1", id: "cu_1" });
    expect(input[2]).toMatchObject({
      call_id: "call_1",
      output: {
        type: "computer_screenshot",
        image_url: expect.stringMatching(/^data:image\/png;base64,/) as string,
      },
    });
    expect(input[2]).not.toHaveProperty("acknowledged_safety_checks");
  });

  it("asks about safety checks and acknowledges them once approved", async () => {
    const asked: string[] = [];
    const accept: Ask = (request) => {
      asked.push(request.message);
      return Promise.resolve({ action: "accept", content: {} });
    };
    const checks = [
      { id: "sc1", code: "irrelevant_domain", message: "Odd site" },
    ];
    const s = setup("gpt-6-astra", checks, accept);
    await s.execute();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Odd site");
    const input = s.calls[1]?.body["input"] as Input;
    expect(input[2]).toMatchObject({ acknowledged_safety_checks: checks });
  });

  it("does not acknowledge a declined safety check and tells the model", async () => {
    const s = setup("gpt-6-astra", [{ id: "sc1" }], undefined, "auto");
    await s.execute();
    expect(s.computer.actions).toEqual([]);
    const input = s.calls[1]?.body["input"] as Input;
    expect(input[2]).not.toHaveProperty("acknowledged_safety_checks");
    expect(input[3]).toMatchObject({ role: "user" });
    expect(JSON.parse(input[3]?.content as string)).toMatchObject({
      error: "denied",
    });
  });

  it("does not acknowledge safety checks of a batch that never reached approval", async () => {
    const ask = vi.fn<Ask>();
    const s = setup("gpt-6-astra", [{ id: "sc1" }], ask, "auto", [
      { type: "click", button: "left", x: 5000, y: 1 },
    ]);
    await s.execute();
    expect(ask).not.toHaveBeenCalled();
    const input = s.calls[1]?.body["input"] as Input;
    expect(input[2]).not.toHaveProperty("acknowledged_safety_checks");
  });

  it("asks once for the whole batch in ask mode", async () => {
    const asked: string[] = [];
    const accept: Ask = (request) => {
      asked.push(request.message);
      return Promise.resolve({ action: "accept", content: {} });
    };
    const s = setup("gpt-6.2-sol", [], accept, "ask");
    await s.execute();
    expect(asked).toHaveLength(1);
    expect(s.computer.actions).toHaveLength(11);
  });

  it("keeps the function tool on other models", async () => {
    const s = setup("gpt-5.5");
    await s.execute();
    expect(s.computer.actions).toEqual([]);
    expect(s.calls[0]?.body["tools"]).toMatchObject([
      { type: "function", name: "computer" },
    ]);
  });
});
