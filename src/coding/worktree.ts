import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

export function worktrees(root: string, home: string) {
  const patches = new Map<string, string>();
  const dir = join(home, "worktrees");
  const apply = async (cwd: string, patch: string, check = false) => {
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${randomUUID()}.patch`);
    await writeFile(file, patch);
    try {
      await git(cwd, ["apply", ...(check ? ["--check"] : []), file]);
    } finally {
      await rm(file, { force: true });
    }
  };
  const top = async () => {
    try {
      return (await git(root, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
      throw new Error("Sub-agents can only edit files in a git repository");
    }
  };
  return {
    patches,
    async create(id: string, from?: string) {
      const repo = await top();
      const start = (await git(repo, ["stash", "create"])).trim() || "HEAD";
      const path = join(
        dir,
        `${id.replace(/\W/g, "")}-${randomUUID().slice(0, 8)}`,
      );
      await mkdir(dir, { recursive: true });
      await git(repo, ["worktree", "add", "--detach", path, start]);
      const dispose = async () => {
        await git(repo, ["worktree", "remove", "--force", path]).catch(() =>
          rm(path, { recursive: true, force: true }),
        );
      };
      try {
        const earlier = from && patches.get(from);
        if (earlier) await apply(path, earlier);
      } catch (error) {
        await dispose();
        throw error;
      }
      const inside = relative(repo, await realpath(root));
      if (inside.startsWith("..")) {
        await dispose();
        throw new Error("The project is outside its git repository");
      }
      return {
        path: join(path, inside),
        finish: async () => {
          await git(path, ["add", "-A"]);
          const patch = await git(path, [
            "diff",
            "--cached",
            "--binary",
            start,
          ]);
          if (!patch.trim()) return "The sub-agent made no file changes.";
          patches.set(id, patch);
          const stat = await git(path, ["diff", "--cached", "--stat", start]);
          return `Its changes are in a separate worktree and not in the project yet:\n${stat.trimEnd()}\nApply them with apply_agent_changes (id ${id}) after checking them.`;
        },
        dispose,
      };
    },
    async apply(id: string) {
      const patch = patches.get(id);
      if (!patch) throw new Error(`No changes from sub-agent ${id}`);
      const repo = await top();
      await apply(repo, patch, true);
      await apply(repo, patch);
      patches.delete(id);
    },
    async files(id: string) {
      const repo = await top();
      const real = await realpath(root);
      const patch = patches.get(id) ?? "";
      return [
        ...new Set(
          [...patch.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)].flatMap(
            (match) => [match[1] ?? "", match[2] ?? ""],
          ),
        ),
      ].map((path) => join(root, relative(real, join(repo, path))));
    },
  };
}
