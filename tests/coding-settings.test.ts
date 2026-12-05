import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createCodingAgent, createFakeProvider } from "../src/index.js";
import { contentText } from "../src/core/content.js";
import type { Approval } from "../src/coding/agent.js";
import { loadSettings, matches, trustProject } from "../src/coding/settings.js";
import { call, say } from "./helpers/fixtures.js";

const signal = new AbortController().signal;
let root: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yada-settings-"));
  home = await mkdtemp(join(tmpdir(), "yada-home-"));
});

const settings = async (path: string, value: unknown) => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value));
};

async function runCalls(
  calls: [string, Record<string, string>][],
  answer: Approval = "no",
) {
  const asked: string[] = [];
  const warned: string[] = [];
  const provider = createFakeProvider((_request, n) => {
    const next = calls[n - 1];
    return next === undefined
      ? say("done")
      : call(next[0], next[1], `c${String(n)}`);
  });
  const agent = await createCodingAgent({
    root,
    home,
    provider,
    approve: ({ rule }) => {
      asked.push(rule);
      return Promise.resolve(answer);
    },
    onWarning: (text) => warned.push(text),
  });
  await agent.send("go", signal);
  const results = provider.requests
    .at(-1)
    ?.messages.flatMap((turn) =>
      turn.role === "tool" ? [contentText(turn.content)] : [],
    );
  return { agent, asked, results, warned };
}

const runCommands = (commands: string[], answer: Approval = "no") =>
  runCalls(
    commands.map((command) => ["bash", { command }]),
    answer,
  );

it("matches rules by tool, exact value and prefix", () => {
  expect(matches("edit_file", "edit_file", { path: "a" }, root)).toBe(true);
  expect(
    matches("bash(npm test*)", "bash", { command: "npm test -w a" }, root),
  ).toBe(true);
  expect(
    matches("bash(npm test*)", "bash", { command: "npm test; rm -rf x" }, root),
  ).toBe(false);
  expect(matches("bash(npm test)", "bash", { command: "npm test" }, root)).toBe(
    true,
  );
  expect(
    matches("bash(rm *)", "bash", { command: "ls && rm -rf x" }, root, true),
  ).toBe(true);
  expect(
    matches("bash(rm *)", "bash", { command: "ls && rm -rf x" }, root),
  ).toBe(false);
  expect(
    matches("write_file(src/*)", "write_file", { path: "./src/a.ts" }, root),
  ).toBe(true);
  expect(
    matches("write_file(src/*)", "write_file", { path: "lib/a.ts" }, root),
  ).toBe(false);
});

it("denies wrapped, nested and path-qualified commands", () => {
  for (const command of [
    "if true; then rm -rf x; fi",
    "(rm -rf x)",
    "{ rm -rf x; }",
    "sudo rm -rf x",
    "FOO=1 env rm -rf x",
    "/bin/rm -rf x",
    "echo a && rm -rf x",
  ])
    expect(matches("bash(rm *)", "bash", { command }, root, true)).toBe(true);
  expect(
    matches(
      "bash(cd a && make)",
      "bash",
      { command: "cd a && make" },
      root,
      true,
    ),
  ).toBe(true);
  expect(
    matches("bash(rm *)", "bash", { command: "echo rm" }, root, true),
  ).toBe(false);
});

it("still asks before protected paths and blocks denied reads", async () => {
  await settings(join(home, "settings.json"), {
    permissions: { allow: ["write_file"], deny: ["read_file(.env)"] },
  });
  await writeFile(join(root, ".env"), "SECRET=1");
  const { asked, results } = await runCalls([
    ["write_file", { path: "a.txt", content: "a" }],
    ["write_file", { path: ".git/hooks/x", content: "a" }],
    ["read_file", { path: "./.env" }],
  ]);
  expect(asked).toEqual(["write_file"]);
  expect(results?.[2]).toContain("deny rule");
  expect(results?.join()).not.toContain("SECRET");
});

it("warns about unknown tools and unreadable project settings", async () => {
  await settings(join(home, "settings.json"), {
    permissions: { allow: ["Bash(ls)", "computer"] },
  });
  await mkdir(join(root, ".yada"));
  await writeFile(join(root, ".yada", "settings.json"), "{");
  const { agent } = await runCommands([]);
  expect(agent.warnings.join("\n")).toMatch(
    /Ignored Invalid settings in .*settings\.json[\s\S]*Unknown tools in permission rules: Bash\(ls\)$/,
  );
});

it("runs the action and warns when a rule cannot be saved", async () => {
  await writeFile(join(root, ".yada"), "");
  const { results, warned } = await runCommands(["echo ok"], "save");
  expect(results?.[0]).toContain("ok");
  expect(warned.join()).toContain("Could not save bash(echo ok)");
});

it("allows and denies from global settings without asking", async () => {
  await settings(join(home, "settings.json"), {
    permissions: { allow: ["bash(echo*)"], deny: ["bash(rm *)"] },
  });
  const { asked, results } = await runCommands([
    "echo hi",
    "ls && rm -rf x",
    "pwd",
  ]);
  expect(asked).toEqual(["bash(pwd)"]);
  expect(results?.[0]).not.toContain("error");
  expect(results?.[1]).toContain("deny rule");
});

it("saves don't-ask-again rules to the project and trusts it", async () => {
  const first = await runCommands(["echo saved"], "save");
  expect(first.asked).toHaveLength(1);
  expect(
    JSON.parse(await readFile(join(root, ".yada", "settings.json"), "utf8")),
  ).toMatchObject({ permissions: { allow: ["bash(echo saved)"] } });
  expect(
    JSON.parse(await readFile(join(home, "settings.json"), "utf8")),
  ).toMatchObject({ trusted: { [root]: expect.any(String) as string } });
  expect((await runCommands(["echo saved"])).asked).toEqual([]);
  root = await mkdtemp(join(tmpdir(), "yada-settings-"));
  expect((await runCommands(["echo saved"])).asked).toHaveLength(1);
});

it("ignores a project's allow rules and mode until it is trusted", async () => {
  await settings(join(root, ".yada", "settings.json"), {
    mode: "auto",
    permissions: { allow: ["bash"], deny: ["bash(pwd*)"] },
  });
  const before = await runCommands(["echo a", "pwd"]);
  expect(before.agent.mode).toBe("ask");
  expect(before.agent.warnings.join()).toContain("until you trust");
  expect(before.asked).toEqual(["bash(echo a)"]);
  expect(before.results?.[1]).toContain("deny rule");
  await trustProject(root, home);
  const after = await runCommands(["echo a"]);
  expect(after.agent.mode).toBe("auto");
  expect(after.agent.warnings).toEqual([]);
  expect(after.asked).toEqual([]);
  await settings(join(root, ".yada", "settings.json"), {
    mode: "auto",
    permissions: { allow: ["bash"] },
  });
  const changed = await loadSettings(root, home);
  expect(changed).toMatchObject({ changed: true, mode: undefined });
});

it("rejects invalid settings files", async () => {
  await settings(join(home, "settings.json"), { mode: "yolo" });
  await expect(runCommands([])).rejects.toThrow("Invalid settings");
});
