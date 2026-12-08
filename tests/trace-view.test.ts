import { Console } from "node:console";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  agentTool,
  createFakeProvider,
  readTool,
  run,
  ToolCallError,
  type ProviderResult,
} from "../src/index.js";
import {
  readTrace,
  recordingHooks,
  type TraceEntry,
} from "../src/entries/trace.js";
import { traceCommand } from "../src/cli/trace.js";
import { traceRows, traceSummary } from "../src/cli/trace-view.js";
import { call, identity, say } from "./helpers/fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const lookup = readTool({
  name: "lookup",
  description: "Look up a record",
  input: z.object({ id: z.string() }),
  authorize: () => Promise.resolve(true),
  execute: ({ id }) =>
    id === "bad"
      ? Promise.reject(
          new ToolCallError("no record", "request_failed", "received"),
        )
      : Promise.resolve(`record ${id}\nsecond line`),
});

async function lines() {
  const entries: TraceEntry[] = [];
  const hooks = recordingHooks({ write: (entry) => void entries.push(entry) });
  const helper = agentTool({
    name: "helper",
    description: "Helps",
    system: "Child",
    hooks,
    tools: [lookup],
    provider: createFakeProvider((request) =>
      request.messages.length === 1
        ? call("lookup", { id: "x" }, "k1")
        : say("child done"),
    ),
  });
  const script: ProviderResult[] = [
    {
      ...call("lookup", { id: "a" }),
      content: "Looking",
      usage: { inputTokens: 1000, outputTokens: 100 },
    },
    {
      content: "",
      toolCalls: [
        { id: "c2", name: "lookup", args: { id: "bad" } },
        { id: "c3", name: "helper", args: { task: "help" } },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 2000, outputTokens: 0 },
    },
    say("All done"),
  ];
  await run({
    provider: createFakeProvider((_request, n) => script[n - 1] ?? say("x")),
    tools: [lookup, helper],
    identity,
    input: "Find a",
    system: "Help",
    signal: AbortSignal.timeout(5000),
    hooks,
  });
  return entries.map((entry) => JSON.stringify(entry));
}
const text = (rows: ReturnType<typeof traceRows>) =>
  rows.flatMap((row) => row.lines.map((line) => line.text.trim()));

it("lists rounds with tokens and cost, and expands context and tool calls", async () => {
  const trace = await readTrace(await lines());
  const pricing = { inputMicrosPer1k: 1000, outputMicrosPer1k: 10_000 };
  expect(traceSummary(trace, pricing).map((line) => line.text)).toEqual([
    expect.stringMatching(/^Trace \S+ {2}fake {2}\d{4}-/) as unknown,
    "3 rounds  3000 in · 100 out tokens · $0.0040  completed",
  ]);
  const closed = traceRows(trace, new Set(), pricing);
  expect(closed.map((row) => row.key)).toEqual([
    "#1",
    "#2",
    "c3#1",
    "c3#2",
    "#3",
  ]);
  expect(closed[0]?.lines[0]?.text).toMatch(
    /^Round 1 {2}1000 in · 100 out tokens · \$0\.0020 {2}1 tool call {2}\d+ (ms|s)$/,
  );
  expect(closed[2]?.lines[0]?.text).toMatch(/^ {2}Round 1 {2}sub-agent c3 /);
  const open = traceRows(trace, new Set(["#1", "#2", "#3"]));
  expect(text(open)).toEqual(
    expect.arrayContaining([
      "Context",
      "+ user: Find a",
      "Reply  Looking · calls lookup",
      "+ assistant: Looking · calls lookup",
      "+ tool: lookup → record a second line",
      "Reply  All done",
    ]),
  );
  const failed = open.find((row) => row.lines[0]?.text.includes('"bad"'));
  expect(failed?.lines[0]?.tone).toBe("red");
  const all = traceRows(trace, "all");
  expect(text(all)).toEqual(
    expect.arrayContaining([
      "error request_failed: Error: no record",
      "record a",
      "second line",
      '"id": "a"',
      "child done",
    ]),
  );
});

it("shows changed prompts, tools and removed turns between rounds", async () => {
  const trace = await readTrace(await lines());
  let n = 0;
  const changed = {
    ...trace,
    steps: trace.steps.map((step) =>
      step.type === "model" && !step.runPath.length && ++n === 2
        ? {
            ...step,
            request: {
              ...step.request,
              system: "Other",
              tools: [],
              messages: step.request.messages.slice(1),
            },
          }
        : step,
    ),
  };
  expect(text(traceRows(changed, new Set(["#2"])))).toEqual(
    expect.arrayContaining([
      "system prompt changed",
      "tools changed",
      "- 1 turns removed",
    ]),
  );
  const summary = {
    ...trace,
    steps: trace.steps.map((step) =>
      step.type === "model" && step.seq === trace.steps.at(-2)?.seq
        ? { ...step, purpose: "summary" as const }
        : step,
    ),
  };
  expect(text(traceRows(summary, new Set(["#3"])))).toContain(
    "summary call  0 in · 0 out tokens",
  );
  const hostile = {
    ...trace,
    steps: trace.steps.map((step) =>
      step.type === "tool" && step.call.id === "c1"
        ? {
            ...step,
            call: { id: "c1", name: "look\u001b]0;x\u0007up", args: undefined },
            content: "a\tb",
          }
        : step,
    ),
  };
  const shown = text(traceRows(hostile, "all"));
  for (const char of ["\u001b", "\u0007", "\t"])
    expect(shown.join("\n")).not.toContain(char);
  expect(shown).toEqual(
    expect.arrayContaining([
      expect.stringContaining("look\\u001b]0;x\\u0007up null"),
    ]),
  );
  const cut = {
    ...trace,
    steps: trace.steps.filter((s) => s.type !== "finished"),
  };
  expect(traceSummary(cut).at(-1)?.text).toMatch(/unfinished$/);
});

it("prints the whole trace when the output isn't a terminal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yada-trace-show-"));
  const file = join(dir, "run.jsonl");
  await writeFile(file, (await lines()).join("\n") + "\n");
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    out.push(line);
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await traceCommand(["show", file, "--pricing", "1000,10000"])).toBe(0);
  expect(out).toContain("  Reply  All done");
  expect(out[1]).toContain("$0.0040");
  expect(await traceCommand(["show", file, "--pricing", "1"])).toBe(2);
  expect(await traceCommand(["show", file, "--at", "1"])).toBe(2);
  expect(await traceCommand(["fork", file, "--pricing", "1,1"])).toBe(2);
});

it("browses rounds and tool calls in the terminal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yada-trace-show-"));
  const file = join(dir, "run.jsonl");
  await writeFile(file, (await lines()).join("\n") + "\n");
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 100,
    rows: 12,
  });
  let screen = "";
  stdout.on("data", (chunk) => {
    screen += String(chunk);
  });
  vi.stubGlobal("console", Object.assign(Object.create(console), { Console }));
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as never);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as never);
  const done = traceCommand(["show", file]);
  const type = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(50);
    }
  };
  await vi.waitFor(() => {
    expect(screen).toContain("Round 3");
  });
  expect(screen).not.toContain("Reply");
  await type("\r");
  await vi.waitFor(() => {
    expect(screen).toContain("Reply  Looking");
  });
  await type("j", "\r");
  await vi.waitFor(() => {
    expect(screen).toContain("second line");
  });
  await type("\x1b[D", "k", "\x1b[D", "\x1b[C");
  for (let i = 0; i < 8; i++) await type("j");
  await type("\r");
  await vi.waitFor(() => {
    expect(screen).toContain("Reply  All done");
  });
  await type("q");
  expect(await done).toBe(0);
});
