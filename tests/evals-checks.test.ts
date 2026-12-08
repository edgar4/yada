import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createFakeProvider,
  readTool,
  run,
  type ProviderResult,
} from "../src/index.js";
import {
  runScenario,
  traceScenario,
  type Scenario,
} from "../src/entries/evals.js";
import {
  readTrace,
  recordingHooks,
  type TraceEntry,
} from "../src/entries/trace.js";
import { evalCommand } from "../src/cli/eval.js";
import { call, identity, say } from "./helpers/fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const lookup = readTool({
  name: "lookup",
  description: "Look up a record",
  input: z.object({ id: z.string() }),
  authorize: () => Promise.resolve(true),
  execute: ({ id }) => Promise.resolve(`record ${id}`),
});
const script: ProviderResult[] = [
  {
    ...call("lookup", { id: "a" }),
    usage: { inputTokens: 100, outputTokens: 20 },
  },
  { ...say("Found a"), usage: { inputTokens: 200, outputTokens: 30 } },
];
const scenario = (expectations: Partial<Scenario["expect"]>): Scenario => ({
  name: "lookup",
  input: "Find a",
  build: () => Promise.resolve({ tools: [lookup] }),
  fake: (_request, n) => script[n - 1] ?? say("x"),
  expect: { status: "completed", ...expectations },
});
const failures = async (
  expectations: Partial<Scenario["expect"]>,
  options?: Parameters<typeof runScenario>[3],
) => {
  const item = scenario(expectations);
  return (
    await runScenario(item, createFakeProvider(item.fake), undefined, options)
  ).failures;
};

it("checks forbidden calls, rounds, tokens, cost and custom assertions", async () => {
  expect(
    await failures({
      notCalls: [{ name: "lookup", args: { id: "b" } }],
      maxRounds: 2,
      maxTokens: 350,
      check: (outcome, calls) =>
        outcome.status === "completed" && calls.length === 1
          ? undefined
          : "bad",
    }),
  ).toEqual([]);
  expect(
    await failures(
      {
        notCalls: [{ name: "lookup" }],
        maxRounds: 1,
        maxTokens: 300,
        maxCostMicros: 50,
        check: () => Promise.resolve("custom failure"),
      },
      { pricing: { inputMicrosPer1k: 100, outputMicrosPer1k: 1000 } },
    ),
  ).toEqual([
    "unexpected lookup call",
    "2 rounds, at most 1 expected",
    "350 tokens, at most 300 expected",
    "cost 80 micros, at most 50 expected",
    "custom failure",
  ]);
  expect(await failures({ maxCostMicros: 1 })).toEqual([
    "maxCostMicros needs pricing",
  ]);
  const limited = { ...scenario({ status: "failed" }), run: { maxRounds: 1 } };
  expect(
    (await runScenario(limited, createFakeProvider(limited.fake))).failures,
  ).toEqual([]);
});

it("grades a rubric with the grader model only", async () => {
  const grader = (content: string) => createFakeProvider(() => say(content));
  expect(await failures({ rubric: "Names the record" })).toEqual([]);
  const passing = grader('{"pass": true, "reason": "ok"}');
  expect(
    await failures({ rubric: "Names the record" }, { grader: passing }),
  ).toEqual([]);
  expect(passing.requests[0]?.messages[0]?.content).toContain("Found a");
  expect(
    await failures(
      { rubric: "Apologizes" },
      { grader: grader('Verdict: {"pass": false, "reason": "no apology"}') },
    ),
  ).toEqual(["rubric: no apology"]);
  for (const reply of ["no json", '{"pass": "yes"}'])
    expect(await failures({ rubric: "x" }, { grader: grader(reply) })).toEqual([
      "rubric: the grader gave no verdict",
    ]);
});

async function recordedTrace() {
  const entries: TraceEntry[] = [];
  await run({
    provider: createFakeProvider((_request, n) => script[n - 1] ?? say("x")),
    tools: [lookup],
    identity,
    input: "Find a",
    history: [{ role: "user", content: "Earlier" }],
    system: "Help",
    signal: AbortSignal.timeout(5000),
    maxRounds: 5,
    limits: { maxToolOutput: 1000 },
    hooks: recordingHooks({ write: (entry) => void entries.push(entry) }),
  });
  return entries.map((entry) => JSON.stringify(entry));
}

it("turns a trace into a scenario that replays the recorded run", async () => {
  const trace = await readTrace(await recordedTrace());
  const item = traceScenario(trace, { name: "from trace" });
  expect(item).toMatchObject({
    name: "from trace",
    input: "Find a",
    history: [{ role: "user", content: "Earlier" }],
    expect: {
      status: "completed",
      text: "Found a",
      calls: [{ name: "lookup", args: { id: "a" } }],
    },
  });
  expect(item.run).toEqual({
    limits: expect.objectContaining({ maxToolOutput: 1000 }) as unknown,
    maxRounds: 5,
  });
  expect((await item.build(createFakeProvider(item.fake))).system).toBe("Help");
  const provider = createFakeProvider(item.fake);
  expect((await runScenario(item, provider)).failures).toEqual([]);
  expect(provider.requests[0]?.system).toBe("Help");
  const edited = traceScenario(trace, {
    name: "edited",
    expect: { status: "completed", notCalls: [{ name: "lookup" }] },
  });
  expect(
    (await runScenario(edited, createFakeProvider(edited.fake))).failures,
  ).toEqual(["unexpected lookup call"]);
  const more = createFakeProvider((_request, n) =>
    n === 1 ? call("lookup", { id: "z" }) : say("Found z"),
  );
  expect((await runScenario(item, more)).failures).toEqual([
    'final text lacks "Found a"',
    'no lookup call with {"id":"a"}',
  ]);
  expect(() => item.fake({} as never, 3)).toThrow(
    "no response for model call 3",
  );
  expect(() =>
    traceScenario({ ...trace, steps: [] }, { name: "empty" }),
  ).toThrow("no root run");
  const change = (type: string, patch: object) => ({
    ...trace,
    steps: trace.steps.map((step) =>
      step.type === type ? { ...step, ...patch } : step,
    ),
  });
  expect(() =>
    traceScenario(change("run_started", { resumed: true }), { name: "x" }),
  ).toThrow("resumed");
  expect(() =>
    traceScenario(change("finished", { type: "suspended" }), { name: "x" }),
  ).toThrow("suspended");
});

it("writes an editable scenario module with yada eval from-trace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yada-eval-cli-"));
  const file = join(dir, "traces", "run #1.jsonl");
  await mkdir(join(dir, "traces"));
  await writeFile(file, (await recordedTrace()).join("\n") + "\n");
  const out = join(dir, "scenario.ts");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await evalCommand(["from-trace", file])).toBe(2);
  expect(await evalCommand(["from-trace", file, "--bad"])).toBe(2);
  expect(
    await evalCommand(["from-trace", file, "--name", "found a", "--out", out]),
  ).toBe(0);
  const generated = (await import(pathToFileURL(out).href)) as {
    default: Scenario;
  };
  expect(generated.default.expect).toEqual({
    status: "completed",
    text: "Found a",
    calls: [{ name: "lookup", args: { id: "a" } }],
  });
  expect(
    (
      await runScenario(
        generated.default,
        createFakeProvider(generated.default.fake),
      )
    ).failures,
  ).toEqual([]);
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  expect(await evalCommand(["from-trace", file, "--name", "x"])).toBe(0);
  expect(printed).toContain(
    'new URL("./traces/run%20%231.jsonl", import.meta.url)',
  );
});
