import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCodingAgent, createFakeProvider } from "../src/index.js";
import type { ApprovalRequest } from "../src/coding/agent.js";
import type { ProviderRequest } from "../src/index.js";
import { commands } from "../src/cli/coding.js";
import { call, say } from "./helpers/fixtures.js";

const signal = new AbortController().signal;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  });
const last = (request: ProviderRequest) =>
  JSON.stringify(request.messages.at(-1));

async function repo() {
  const root = await mkdtemp(join(tmpdir(), "yada-wt-"));
  const home = await mkdtemp(join(tmpdir(), "yada-home-"));
  git(root, "init", "-q");
  await writeFile(join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  await writeFile(join(root, "a.txt"), "one\ntwo\n");
  await writeFile(join(root, "notes.txt"), "untracked notes\n");
  return { root, home };
}

describe("worktree sub-agents", { timeout: 30_000 }, () => {
  it("edits in a worktree, then applies the changes after approval", async () => {
    const { root, home } = await repo();
    const requests: ApprovalRequest[] = [];
    const steps = [
      call("agent", { task: "change two", isolated: true }, "c1"),
      call(
        "edit_file",
        { path: "a.txt", old_string: "two", new_string: "three" },
        "e1",
      ),
      call("bash", { command: "cat a.txt" }, "b1"),
    ];
    const provider = createFakeProvider((request, n) =>
      n <= 3
        ? (steps[n - 1] ?? say(""))
        : n === 4
          ? say(`child saw ${last(request)}`)
          : n === 5
            ? call("apply_agent_changes", { id: "c1" }, "c2")
            : say(JSON.stringify(request.messages.slice(-3))),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: (request) => {
        requests.push(request);
        return Promise.resolve("yes");
      },
    });
    const result = await agent.send("delegate", signal);
    const text = result.status === "completed" ? result.text : "";
    expect(text).toContain("one\\\\nthree");
    expect(text).toContain("apply_agent_changes (id c1)");
    expect(text).toContain("Applied the changes from sub-agent c1");
    expect(requests.map((request) => request.tool)).toEqual([
      "bash",
      "apply_agent_changes",
    ]);
    expect(requests[0]?.preview).toContain("[general sub-agent");
    expect(requests[1]?.preview).toContain("+three");
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\nthree\n");
    expect(git(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(await agent.undo()).toEqual(["a.txt"]);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\ntwo\n");
  });

  it("merges sub-agent changes to the same file and marks conflicts", async () => {
    const { root, home } = await repo();
    await writeFile(join(root, "a.txt"), "one\nx\ny\nz\ntwo\n");
    const edit = (from: string, to: string, id: string) =>
      call(
        "edit_file",
        { path: "a.txt", old_string: from, new_string: to },
        id,
      );
    const steps = [
      call("agent", { task: "x", isolated: true }, "c1"),
      edit("one", "ONE", "e1"),
      say("done"),
      call("agent", { task: "y", isolated: true }, "c2"),
      edit("two", "TWO", "e2"),
      say("done"),
      call("apply_agent_changes", { id: "c1" }, "c3"),
      call("apply_agent_changes", { id: "c2" }, "c4"),
      undefined,
      call("agent", { task: "z", isolated: true }, "c5"),
      edit("ONE", "1", "e3"),
      say("done"),
      call("agent", { task: "w", isolated: true }, "c6"),
      edit("ONE", "uno", "e4"),
      say("done"),
      call("apply_agent_changes", { id: "c5" }, "c7"),
      call("apply_agent_changes", { id: "c6" }, "c8"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("yes"),
    });
    expect(await agent.send("go", signal)).toMatchObject({
      text: expect.stringContaining(
        "Applied the changes from sub-agent c2.",
      ) as string,
    });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe(
      "ONE\nx\ny\nz\nTWO\n",
    );
    expect(await agent.send("again", signal)).toMatchObject({
      text: expect.stringContaining(
        "merged cleanly: a.txt (conflict markers).",
      ) as string,
    });
    expect(await readFile(join(root, "a.txt"), "utf8")).toContain(
      "<<<<<<< project\n1\n=======\nuno\n>>>>>>> sub-agent",
    );
    expect(git(root, "status", "--short")).toBe(" M a.txt\n?? notes.txt\n");
  });

  it("merges added, deleted, binary and non-ASCII files and names each conflict", async () => {
    const { root, home } = await repo();
    await writeFile(join(root, "b.bin"), "\0base");
    await writeFile(join(root, "é.txt"), "base\n");
    await writeFile(join(root, "keep.txt"), "keep\n");
    await writeFile(join(root, "gone.txt"), "gone\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "files");
    const both = (text: string) =>
      `printf '\\0${text}' > b.bin && echo ${text} > é.txt && echo ${text} > new.txt`;
    const steps = [
      call("agent", { task: "x", isolated: true }, "c1"),
      call(
        "bash",
        { command: `${both("one")} && echo one > keep.txt && rm gone.txt` },
        "b1",
      ),
      say("done"),
      call("agent", { task: "y", isolated: true }, "c2"),
      call(
        "bash",
        { command: `${both("two")} && rm keep.txt && echo two > gone.txt` },
        "b2",
      ),
      say("done"),
      call("apply_agent_changes", { id: "c1" }, "c3"),
      call("apply_agent_changes", { id: "c2" }, "c4"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("yes"),
    });
    const result = await agent.send("go", signal);
    const text = result.status === "completed" ? result.text : "";
    for (const note of [
      "b.bin (binary, kept the project's version)",
      "é.txt (conflict markers)",
      "new.txt (conflict markers)",
      "keep.txt (deleted by the sub-agent, kept the project's version)",
      "gone.txt (deleted in the project, restored the sub-agent's version)",
    ])
      expect(text).toContain(note);
    expect(await readFile(join(root, "b.bin"), "utf8")).toBe("\0one");
    expect(await readFile(join(root, "new.txt"), "utf8")).toContain(">>>>>>>");
    expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("one\n");
    expect(await readFile(join(root, "gone.txt"), "utf8")).toBe("two\n");
    expect(git(root, "diff", "--cached")).toBe("");
  });

  it("starts a continued sub-agent from its earlier changes", async () => {
    const { root, home } = await repo();
    const steps = [
      call("agent", { task: "first", isolated: true }, "c1"),
      call(
        "edit_file",
        { path: "a.txt", old_string: "two", new_string: "three" },
        "e1",
      ),
      say("did it"),
      call("agent", { task: "again", continue: "c1" }, "c2"),
      call("read_file", { path: "a.txt" }, "r1"),
      say("read"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("yes"),
    });
    await agent.send("go", signal);
    expect(JSON.stringify(provider.requests[5]?.messages)).toContain("three");
    expect(last(provider.requests[6] as ProviderRequest)).toContain(
      "apply_agent_changes (id c2)",
    );
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\ntwo\n");
  });

  it("asks before a sub-agent edits git metadata in its worktree", async () => {
    const { root, home } = await repo();
    const asked: string[] = [];
    const steps = [
      call("agent", { task: "x", isolated: true }, "c1"),
      call("write_file", { path: ".git", content: "gitdir: /tmp" }, "w1"),
      say("tried"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      mode: "auto-edit",
      approve: ({ tool, preview }) => {
        asked.push(`${tool}: ${preview.slice(0, 18)}`);
        return Promise.resolve("no");
      },
    });
    await agent.send("go", signal);
    expect(asked).toEqual(["write_file: [general sub-agent"]);
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain("denied");
    expect(git(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("scopes approvals and deny rules to the worktree", async () => {
    const { root, home } = await repo();
    await writeFile(join(root, "secret.txt"), "s3cret\n");
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ permissions: { deny: ["read_file(secret.txt)"] } }),
    );
    const asked: string[] = [];
    let tree = "";
    const provider = createFakeProvider((request, n) => {
      if (request.system.includes("own git worktree"))
        tree ||= /Working directory: (.+)\n/.exec(request.system)?.[1] ?? "";
      return (
        [
          call("agent", { task: "look", isolated: true }, "c1"),
          call("read_file", { path: join(tree, "secret.txt") }, "r1"),
          call("bash", { command: "echo one" }, "b1"),
          call("bash", { command: "echo two" }, "b2"),
          call("read_file", { path: "notes.txt" }, "r2"),
          say(JSON.stringify(request.messages)),
          call("bash", { command: "echo main" }, "b3"),
        ][n - 1] ?? say(last(request))
      );
    });
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: ({ preview }) => {
        asked.push(preview.split("\n")[0] ?? "");
        return Promise.resolve(asked.length === 1 ? "always" : "yes");
      },
    });
    await agent.send("go", signal);
    const child = JSON.stringify(provider.requests[5]?.messages);
    expect(child).toContain("deny rule");
    expect(child).not.toContain("s3cret");
    expect(child).toContain("untracked notes");
    expect(asked).toEqual([
      "[general sub-agent, in its own worktree]",
      "$ echo main",
    ]);
  });

  it("asks once at a time when sub-agents run in parallel", async () => {
    const { root, home } = await repo();
    let active = 0;
    let peak = 0;
    const provider = createFakeProvider((request) => {
      const tools = request.messages.filter((turn) => turn.role === "tool");
      if (request.system.includes("own git worktree"))
        return tools.length
          ? say("done")
          : call("bash", { command: "echo hi" }, "b");
      return tools.length
        ? say(last(request))
        : {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              ...["a", "b"].map((id) => ({
                id,
                name: "agent",
                args: { task: id, isolated: true, background: true },
              })),
              { id: "w", name: "wait_agents", args: {} },
            ],
          };
    });
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        return "yes";
      },
    });
    expect(await agent.send("go", signal)).toMatchObject({
      text: expect.stringContaining("made no file changes") as string,
    });
    expect(peak).toBe(1);
  });

  it("restores deleted folders on undo and keeps deny rules for patches", async () => {
    const { root, home } = await repo();
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "b.txt"), "b\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "sub");
    await writeFile(
      join(home, "settings.json"),
      JSON.stringify({ permissions: { deny: ["edit_file(a.txt)"] } }),
    );
    const steps = [
      call("agent", { task: "x", isolated: true }, "c1"),
      call("bash", { command: "rm -r sub && echo x > a.txt" }, "b1"),
      say("done"),
      call("apply_agent_changes", { id: "c1" }, "c2"),
      undefined,
      call("agent", { task: "y", isolated: true }, "c3"),
      call("bash", { command: "rm -r sub" }, "b2"),
      say("done"),
      call("apply_agent_changes", { id: "c3" }, "c4"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("yes"),
    });
    expect(await agent.send("go", signal)).toMatchObject({
      text: expect.stringContaining("deny rule") as string,
    });
    expect(await agent.send("again", signal)).toMatchObject({
      text: expect.stringContaining("Applied") as string,
    });
    await expect(access(join(root, "sub"))).rejects.toThrow();
    await agent.undo();
    expect(await readFile(join(root, "sub", "b.txt"), "utf8")).toBe("b\n");
  });

  it("drops queued approvals when the turn is cancelled", async () => {
    const { root, home } = await repo();
    const controller = new AbortController();
    let asked = 0;
    const provider = createFakeProvider((request) => {
      const tools = request.messages.filter((turn) => turn.role === "tool");
      if (request.system.includes("own git worktree"))
        return tools.length
          ? say("done")
          : call("bash", { command: "echo hi" }, "b");
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: ["a", "b"].map((id) => ({
          id,
          name: "agent",
          args: { task: id, isolated: true },
        })),
      };
    });
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: async () => {
        asked++;
        await new Promise((resolve) => setTimeout(resolve, 500));
        controller.abort();
        return "yes";
      },
    });
    expect(await agent.send("go", controller.signal)).toMatchObject({
      status: "cancelled",
    });
    expect(asked).toBe(1);
  });

  it("guards git metadata and hooks in worktrees and when applying", async () => {
    const { root, home } = await repo();
    await mkdir(join(home, "worktrees", "99999999-stale"), { recursive: true });
    await mkdir(join(home, "worktrees", "1-old"));
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(join(home, "worktrees", "1-old"), old, old);
    const asked: string[] = [];
    const steps = [
      call("agent", { task: "x", isolated: true }, "c1"),
      call("write_file", { path: ".husky/pre-commit", content: "x" }, "w1"),
      call("write_file", { path: ".git", content: "gitdir: /nowhere" }, "w2"),
      say("wrote"),
      call("apply_agent_changes", { id: "c1" }, "c2"),
    ];
    const provider = createFakeProvider(
      (request, n) => steps[n - 1] ?? say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      mode: "auto-edit",
      approve: ({ tool }) => {
        asked.push(tool);
        return Promise.resolve("yes");
      },
    });
    const result = await agent.send("go", signal);
    expect(asked).toEqual(["write_file", "write_file", "apply_agent_changes"]);
    expect(result).toMatchObject({
      text: expect.stringContaining("Applied the changes") as string,
    });
    expect(await readFile(join(root, ".husky", "pre-commit"), "utf8")).toBe(
      "x",
    );
    await expect(
      access(join(home, "worktrees", "99999999-stale")),
    ).rejects.toThrow();
    await expect(access(join(home, "worktrees", "1-old"))).rejects.toThrow();
  });

  it("tells the sub-agent about skipped files and previews binary changes as text", async () => {
    const { root, home } = await repo();
    await mkdir(join(root, "many"));
    for (let i = 0; i < 1001; i++)
      await writeFile(join(root, "many", String(i)), "");
    const previews: string[] = [];
    let system = "";
    const provider = createFakeProvider((request, n) => {
      if (request.system.includes("own git worktree")) system = request.system;
      return (
        [
          call("agent", { task: "x", isolated: true }, "c1"),
          call("bash", { command: "printf 'a\\0b' > b.bin" }, "b1"),
          say("done"),
          call("apply_agent_changes", { id: "c1" }, "c2"),
        ][n - 1] ?? say(last(request))
      );
    });
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: ({ preview }) => {
        previews.push(preview);
        return Promise.resolve("yes");
      },
    });
    await agent.send("go", signal);
    expect(system).toContain("2 more were left out");
    expect(previews[1]).toContain("Binary files");
    expect(previews[1]).not.toContain("GIT binary patch");
    expect(await readFile(join(root, "b.bin"), "utf8")).toBe("a\0b");
  });

  it("reports when the project is not a git repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "yada-nogit-"));
    const home = await mkdtemp(join(tmpdir(), "yada-home-"));
    const provider = createFakeProvider((request, n) =>
      n === 1
        ? call("agent", { task: "x", isolated: true })
        : say(last(request)),
    );
    const agent = await createCodingAgent({
      root,
      home,
      provider,
      approve: () => Promise.resolve("yes"),
    });
    expect(await agent.send("go", signal)).toMatchObject({
      text: expect.stringContaining("git repository") as string,
    });
    agent.mode = "plan";
    await agent.send("plan", signal);
    const spec = provider.requests
      .at(-1)
      ?.tools.find((tool) => tool.name === "agent");
    expect(JSON.stringify(spec?.parameters)).not.toContain("isolated");
    expect(
      await commands(agent, { provider: "fake" } as never).run("/agents", ""),
    ).toContain("general");
  });
});
