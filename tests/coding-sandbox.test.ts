import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  codingSystem,
  codingTools,
  createCodingAgent,
  createFakeProvider,
  listSessions,
} from "../src/index.js";
import type { ReadTool, Tool, WriteTool } from "../src/index.js";

const identity = { actorId: "a", tenantId: "t" };
const signal = new AbortController().signal;
let parent: string;
let root: string;
let tools: Map<string, Tool>;
const read = (name: string, args: unknown) =>
  (tools.get(name) as ReadTool).execute(args, identity, signal);
const prepare = (name: string, args: unknown) =>
  (tools.get(name) as WriteTool).prepare(args, identity, signal);
const execute = (name: string, args: unknown, version: string, s = signal) =>
  (tools.get(name) as WriteTool).execute(args, {
    identity,
    signal: s,
    operationId: "op",
    version,
  });

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "yada-sandbox-"));
  root = join(parent, "project");
  await mkdir(root);
  await writeFile(join(parent, "secret.txt"), "TOKEN\n");
  await writeFile(join(root, "a.txt"), "TOKEN\n");
  await symlink(join(parent, "secret.txt"), join(root, "link.txt"));
  tools = new Map(codingTools({ root }).map((tool) => [tool.spec.name, tool]));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps glob patterns and symlinks inside the project", async () => {
  expect(await read("list_files", { pattern: "../*" })).not.toContain("secret");
  expect(await read("list_files", { pattern: "**/*" })).toBe("a.txt");
  vi.stubEnv("PATH", join(parent, "none"));
  expect(await read("grep", { pattern: "TOKEN", glob: "../*" })).toBe(
    "No matches",
  );
  expect(await read("grep", { pattern: "TOKEN" })).toBe("a.txt:1:TOKEN");
});

it("allows names that start with two dots", async () => {
  await writeFile(join(root, "..foo"), "x");
  expect(await read("read_file", { path: "..foo" })).toContain("x");
  await expect(read("read_file", { path: "../secret.txt" })).rejects.toThrow(
    "outside the project",
  );
});

it("hides YADA_ variables from commands", async () => {
  vi.stubEnv("YADA_LLM_API_KEY", "sk-secret");
  vi.stubEnv("KEEP_ME", "kept");
  const result = await execute(
    "bash",
    { command: 'echo "[$YADA_LLM_API_KEY][$KEEP_ME]"' },
    "1",
  );
  expect(result).toContain("[][kept]");
});

it("kills the whole process group when cancelled", async () => {
  const result = await execute(
    "bash",
    { command: "sleep 30 & echo $!; wait", timeout_ms: 300 },
    "1",
  );
  const pid = Number(result.split("\n")[0]);
  expect(result).toContain("timed out or cancelled");
  await vi.waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

it("decodes split multibyte output and truncates once", async () => {
  expect(
    await execute(
      "bash",
      { command: "printf '\\xc3'; sleep 0.2; printf '\\xa9'" },
      "1",
    ),
  ).toContain("é");
  const long = await execute(
    "bash",
    { command: "head -c 200000 /dev/zero | tr '\\0' a" },
    "1",
  );
  expect(long.length).toBeLessThan(31_000);
  expect(long).toContain("[... 170000 characters omitted ...]");
});

it("rejects an edit when the file changed after approval", async () => {
  const args = { path: "a.txt", old_string: "TOKEN", new_string: "OTHER" };
  const { version } = await prepare("edit_file", args);
  await writeFile(join(root, "a.txt"), "TOKEN changed\n");
  await expect(execute("edit_file", args, version)).rejects.toThrow(
    "changed after",
  );
  const fresh = await prepare("edit_file", args);
  await execute("edit_file", args, fresh.version);
  expect(await readFile(join(root, "a.txt"), "utf8")).toBe("OTHER changed\n");
});

const writing = (path: string) =>
  createFakeProvider((_request, n) =>
    n === 1
      ? {
          content: "",
          toolCalls: [
            { id: "c1", name: "write_file", args: { path, content: "x" } },
          ],
          finishReason: "tool_calls",
        }
      : { content: "ok", toolCalls: [], finishReason: "stop" },
  );

it("asks before auto-edit writes under .git and .husky", async () => {
  for (const [path, asked] of [
    ["fine.txt", 0],
    [".git/hooks/pre-commit", 1],
    [".husky/pre-push", 1],
  ] as const) {
    const approve = vi.fn(() => Promise.resolve("no" as const));
    const agent = await createCodingAgent({
      root,
      home: parent,
      provider: writing(path),
      approve,
      mode: "auto-edit",
    });
    await agent.send("go", signal);
    expect(approve).toHaveBeenCalledTimes(asked);
  }
});

it("skips corrupt session files and saves atomically", async () => {
  const agent = await createCodingAgent({
    root,
    home: parent,
    provider: writing("fine.txt"),
    approve: () => Promise.resolve("yes"),
  });
  await agent.send("go", signal);
  const dir = join(parent, "sessions");
  await writeFile(join(dir, "broken.json"), "{not json");
  await writeFile(join(dir, "wrong.json"), '{"id":1}');
  expect(await listSessions(root, parent)).toHaveLength(1);
  expect((await readdir(dir)).every((name) => name.endsWith(".json"))).toBe(
    true,
  );
});

it("reads user instructions from the given home", async () => {
  await writeFile(join(parent, "YADA.md"), "be brief");
  expect(await codingSystem(root, parent)).toContain("be brief");
});
