import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createCodingAgent,
  createFakeProvider,
  delegateTool,
  delegationSystem,
  loadAgentRoles,
  onRequestDelegation,
  parseAgentRole,
  readTool,
  run,
  writeTool,
  type ProviderRequest,
} from "../src/index.js";
import { call, identity, say } from "./helpers/fixtures.js";

const signal = new AbortController().signal;
const authorize = () => Promise.resolve(true);
const lookup = readTool({
  name: "lookup",
  description: "d",
  input: z.strictObject({}),
  authorize,
  execute: () => Promise.resolve("found it"),
});
const remove = writeTool({
  name: "remove",
  description: "d",
  input: z.strictObject({}),
  authorize,
  version: "1",
  prepare: () => Promise.resolve({ preview: "remove", version: "1" }),
  execute: () => Promise.resolve("removed"),
});
const reviewer = `---
name: reviewer
description: Reviews code
tools: lookup, Read
model: sonnet
---
Review carefully.`;

describe("agent roles", () => {
  it("parses Claude-style agent files", () => {
    expect(parseAgentRole(reviewer, "reviewer.md")).toEqual({
      name: "reviewer",
      description: "Reviews code",
      system: "Review carefully.",
      tools: ["lookup", "Read"],
    });
    expect(
      parseAgentRole(
        "---\ndescription: d\nmodel: small-1\nmaxRounds: 3\n---\nGo.",
        "/x/fast.md",
      ),
    ).toMatchObject({ name: "fast", model: "small-1", maxRounds: 3 });
    expect(() => parseAgentRole("---\nname: x\n---\nGo.", "x.md")).toThrow(
      "Agent x.md",
    );
    expect(() => parseAgentRole("Go.", "x.md")).toThrow();
  });

  it("loads roles from directories, first definition wins", async () => {
    const first = await mkdtemp(join(tmpdir(), "yada-agents-"));
    const second = await mkdtemp(join(tmpdir(), "yada-agents-"));
    await writeFile(join(first, "reviewer.md"), reviewer);
    await writeFile(join(first, "broken.md"), "no frontmatter");
    await writeFile(join(second, "reviewer.md"), reviewer);
    await writeFile(join(second, "notes.txt"), "ignored");
    const { roles, warnings } = await loadAgentRoles([
      first,
      second,
      join(first, "missing"),
    ]);
    expect(roles.map((role) => role.name)).toEqual(["reviewer"]);
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).toContain("already defined");
  });
});

describe("delegateTool", () => {
  it("lets the model pick a role, with its tools and model", async () => {
    const child = createFakeProvider((request, n) =>
      n === 1 ? call("lookup", {}) : say(`report: ${request.system}`),
    );
    const models: string[] = [];
    const tool = delegateTool({
      provider: createFakeProvider(() => say("unused")),
      providerFor: (model) => {
        models.push(model);
        return child;
      },
      tools: [lookup, remove],
      roles: [
        {
          name: "fast",
          description: "Quick",
          system: "Be quick.",
          model: "small-1",
          tools: ["lookup", "remove"],
        },
      ],
      system: "Shared context.",
    });
    expect(tool.spec.description).toContain("- general:");
    expect(tool.spec.description).toContain("- fast: Quick");
    const parent = createFakeProvider((request, n) =>
      n === 1
        ? call("agent", { role: "fast", task: "find it" })
        : say(JSON.stringify(request.messages.at(-1))),
    );
    const result = await run({
      provider: parent,
      tools: [tool],
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(models).toEqual(["small-1"]);
    expect(child.requests[0]?.tools.map((spec) => spec.name)).toEqual([
      "lookup",
    ]);
    expect(child.requests[0]?.messages[0]).toEqual({
      role: "user",
      content: "find it",
    });
    expect(result).toMatchObject({
      text: expect.stringContaining("Be quick.\\n\\nShared context.") as string,
    });
  });

  it("defaults to the general role and rejects unknown roles", async () => {
    const provider = createFakeProvider((request, n) =>
      n === 1
        ? call("agent", { task: "look" })
        : n === 2
          ? say("child done")
          : n === 3
            ? call("agent", { role: "nope", task: "x" }, "c2")
            : say(JSON.stringify(request.messages.at(-1))),
    );
    const tool = delegateTool({ provider, tools: [lookup] });
    const result = await run({
      provider,
      tools: [tool],
      identity,
      input: "go",
      system: "p",
      signal,
    });
    expect(provider.requests[1]?.system).toContain("You are a sub-agent");
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain(
      "child done",
    );
    expect(result).toMatchObject({
      text: expect.stringContaining("invalid") as string,
    });
  });
});

describe("coding agent delegation", () => {
  it("offers project agents and follows autoDelegate", async () => {
    const root = await mkdtemp(join(tmpdir(), "yada-code-"));
    const home = await mkdtemp(join(tmpdir(), "yada-home-"));
    await mkdir(join(root, ".yada", "agents"), { recursive: true });
    await writeFile(join(root, ".yada", "agents", "reviewer.md"), reviewer);
    await writeFile(
      join(root, ".yada", "agents", "porter.md"),
      "---\ndescription: Claude names\ntools: Read, Grep\ndisallowedTools: Grep\n---\nPort.",
    );
    await writeFile(
      join(root, ".yada", "agents", "odd.md"),
      "---\ndescription: Nothing known\ntools: Foo\n---\nOdd.",
    );
    await writeFile(join(root, "a.txt"), "hello");
    const script = (request: ProviderRequest, n: number) =>
      n === 1
        ? call("agent", { role: "general", task: "read a.txt" })
        : n === 2
          ? call("read_file", { path: "a.txt" }, "c2")
          : say(JSON.stringify(request.messages.at(-1)));
    const provider = createFakeProvider(script);
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("no"),
    });
    expect(agent.warnings).toEqual(["Agent odd lists no tools yada has: Foo"]);
    expect(agent.agents.find((role) => role.name === "porter")).toMatchObject({
      tools: ["read_file", "grep"],
      disallowedTools: ["grep"],
    });
    const result = await agent.send("check", signal);
    expect(provider.requests[0]?.system).toContain(delegationSystem);
    expect(provider.requests[0]?.tools.map((spec) => spec.name)).toEqual(
      expect.arrayContaining([
        "agent",
        "wait_agents",
        "list_agents",
        "stop_agent",
      ]),
    );
    expect(
      provider.requests[0]?.tools.find((spec) => spec.name === "agent")
        ?.description,
    ).toContain("- reviewer:");
    expect(provider.requests[1]?.tools.map((spec) => spec.name)).not.toContain(
      "edit_file",
    );
    expect(provider.requests[1]?.system).toContain(
      `Working directory: ${root}`,
    );
    expect(result).toMatchObject({
      text: expect.stringContaining("hello") as string,
    });
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({
        autoDelegate: false,
        permissions: { deny: ["read_file(a.txt)"] },
      }),
    );
    const quiet = createFakeProvider(script);
    const off = await createCodingAgent({
      root,
      home,
      provider: quiet,
      approve: () => Promise.resolve("no"),
    });
    expect(await off.send("check", signal)).toMatchObject({
      text: expect.stringContaining("deny rule") as string,
    });
    expect(quiet.requests[0]?.system).toContain(onRequestDelegation);
  });

  it("counts sub-agents' reserved call costs against the parent's budget", async () => {
    const child = createFakeProvider((request, n) =>
      request.messages.length < 8
        ? call("noop", {}, `t${String(n)}`)
        : say("ok"),
    );
    const parent = createFakeProvider((_request, n) =>
      n <= 3
        ? call("agent", { task: `t${String(n)}` }, `a${String(n)}`)
        : say("done"),
    );
    const noop = readTool({
      name: "noop",
      description: "n",
      input: z.strictObject({}),
      authorize: () => Promise.resolve(true),
      execute: () => Promise.resolve("x"),
    });
    await run({
      provider: parent,
      tools: [delegateTool({ provider: child, tools: [noop] })],
      identity,
      input: "go",
      system: "s",
      signal,
      limits: { maxCostMicros: 100, costPerCallMicros: 10 },
    });
    expect(
      (child.requests.length + parent.requests.length) * 10,
    ).toBeLessThanOrEqual(100);
  });
});
