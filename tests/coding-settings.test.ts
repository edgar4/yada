import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { createCodingAgent, createFakeProvider } from "../src/index.js";
import { contentText } from "../src/core/content.js";
import type { Approval } from "../src/coding/agent.js";
import { matches, trustProject } from "../src/coding/settings.js";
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

async function runCommands(commands: string[], answer: Approval = "no") {
  const asked: string[] = [];
  const provider = createFakeProvider((_request, n) => {
    const command = commands[n - 1];
    return command === undefined
      ? say("done")
      : call("bash", { command }, `c${String(n)}`);
  });
  const agent = await createCodingAgent({
    root,
    home,
    provider,
    approve: ({ rule }) => {
      asked.push(rule);
      return Promise.resolve(answer);
    },
  });
  await agent.send("go", signal);
  const results = provider.requests
    .at(-1)
    ?.messages.flatMap((turn) =>
      turn.role === "tool" ? [contentText(turn.content)] : [],
    );
  return { agent, asked, results };
}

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
  ).toMatchObject({ trusted: [root] });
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
});

it("rejects invalid settings files", async () => {
  await settings(join(home, "settings.json"), { mode: "yolo" });
  await expect(runCommands([])).rejects.toThrow("Invalid settings");
});
