import { describe, expect, it } from "vitest";
import {
  agentControlTools,
  createFakeProvider,
  delegateTool,
  run,
} from "../src/index.js";
import type { ProviderRequest } from "../src/index.js";
import { runDurable } from "../src/storage/durable-run.js";
import { storageFixture } from "./helpers/storage.js";
import { call, identity, say } from "./helpers/fixtures.js";

const signal = new AbortController().signal;
const last = (request: ProviderRequest) =>
  JSON.stringify(request.messages.at(-1));
const roles = [{ name: "fast", description: "Quick", system: "Be quick." }];

function script(followUp: unknown) {
  const child = createFakeProvider((request) =>
    say(`${request.system} saw ${String(request.messages.length)} turns`),
  );
  const parent = createFakeProvider((request, n) =>
    n === 1
      ? call("agent", { role: "fast", task: "first" }, "c1")
      : n === 2
        ? call("agent", followUp, "c2")
        : say(last(request)),
  );
  const tools = [
    delegateTool({ provider: child, tools: [], roles }),
    ...agentControlTools(),
  ];
  return { child, parent, tools };
}

describe("continuing sub-agents", () => {
  it("continues a finished sub-agent with its context and role", async () => {
    const { child, parent, tools } = script({
      continue: "c1",
      task: "follow up",
    });
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(child.requests[1]?.messages).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "Be quick. saw 1 turns", toolCalls: [] },
      { role: "user", content: "follow up" },
    ]);
    expect(result).toMatchObject({
      text: expect.stringContaining("Be quick. saw 3 turns") as string,
    });
  });

  it("continues in the background and follows a chain of continuations", async () => {
    const child = createFakeProvider((request) =>
      say(`${request.system} saw ${String(request.messages.length)} turns`),
    );
    const parent = createFakeProvider(
      (request, n) =>
        [
          call("agent", { role: "fast", task: "a" }, "c1"),
          call("agent", { continue: "c1", task: "b" }, "c2"),
          call("agent", { continue: "c2", task: "c", background: true }, "c3"),
          call("wait_agents", {}, "c4"),
        ][n - 1] ?? say(last(request)),
    );
    const result = await run({
      provider: parent,
      tools: [
        delegateTool({ provider: child, tools: [], roles }),
        ...agentControlTools(),
      ],
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("Be quick. saw 5 turns") as string,
    });
  });

  it("refuses unknown ids", async () => {
    const { parent, tools } = script({ continue: "nope", task: "x" });
    const result = await run({
      provider: parent,
      tools,
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("not_found") as string,
    });
  });

  it("recalls a durable sub-agent from the run store", async () => {
    const s = await storageFixture("sqlite");
    const { child, parent, tools } = script({
      continue: "c1",
      task: "follow up",
    });
    const result = await runDurable({
      provider: parent,
      tools,
      identity: s.identity,
      input: "go",
      system: "p",
      runId: "p",
      profileId: "v1",
      store: s.storage.runs,
      signal: AbortSignal.timeout(5000),
    });
    expect(child.requests[1]?.messages).toHaveLength(3);
    expect(result).toMatchObject({
      text: expect.stringContaining("saw 3 turns") as string,
    });
  });
});
