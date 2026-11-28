import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../src/index.js", async (original) => ({
  ...(await original<object>()),
  connectMcp: () =>
    Promise.resolve({
      tools: [
        {
          effect: "write",
          version: "1",
          spec: { name: "srv__w" },
          prepare: () => {
            calls.push("prepare");
            return Promise.resolve({ preview: "WILL CHANGE", version: "v9" });
          },
          execute: (_args: unknown, context: { version: string }) => {
            calls.push(`execute ${context.version}`);
            return Promise.resolve("done");
          },
        },
      ],
      prompts: () => Promise.resolve([]),
      close: () => Promise.resolve(),
    }),
}));
const { qualifyMcp } = await import("../src/cli/qualify-mcp.js");

it("prepares and previews write tools, validates entries, writes private output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yada-qualify-write-"));
  const file = join(dir, "servers.json");
  const out = join(dir, "out.json");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "table").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await writeFile(
    file,
    JSON.stringify([{ server: { name: "srv" }, call: { tool: "w" } }]),
  );
  expect(await qualifyMcp([file, "--out", out])).toBe(0);
  expect(calls).toEqual(["prepare", "execute v9"]);
  expect(String(log.mock.calls[0]?.[0])).toContain("WILL CHANGE");
  expect((await stat(out)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(out, "utf8"))).toHaveLength(1);
  await writeFile(file, JSON.stringify([{ server: 5 }]));
  expect(await qualifyMcp([file])).toBe(2);
  expect(error).toHaveBeenCalled();
});
