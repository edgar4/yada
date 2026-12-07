import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
const maxUntracked = 1000;
const staleMs = 24 * 60 * 60 * 1000;

export function worktrees(root: string, home: string) {
  const changes = new Map<
    string,
    { patch: string; preview: string; files: string[]; paths: string[] }
  >();
  const dir = join(home, "worktrees");
  const apply = async (cwd: string, patch: string) => {
    await mkdir(dir, { recursive: true });
    const file = join(dir, `patch-${randomUUID()}`);
    await writeFile(file, patch);
    try {
      await git(cwd, ["apply", file]);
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
  const sweep = async (repo: string) => {
    for (const name of await readdir(dir).catch(() => [])) {
      const pid = Number(/^(\d+)-/.exec(name)?.[1]);
      if (!pid || pid === process.pid) continue;
      const old = await stat(join(dir, name)).then(
        (info) => Date.now() - info.mtimeMs > staleMs,
        () => false,
      );
      if (old || !alive(pid))
        await rm(join(dir, name), { recursive: true, force: true });
    }
    await git(repo, ["worktree", "prune"]).catch(() => undefined);
  };
  return {
    patch: (id: string) => changes.get(id)?.patch,
    preview: (id: string) => changes.get(id)?.preview,
    files: (id: string) => changes.get(id)?.files ?? [],
    clear: () => {
      changes.clear();
    },
    async create(id: string, from?: string) {
      const repo = await top();
      const inside = relative(repo, await realpath(root));
      if (inside.startsWith(".."))
        throw new Error("The project is outside its git repository");
      await mkdir(dir, { recursive: true });
      await sweep(repo);
      const start = (await git(repo, ["stash", "create"])).trim() || "HEAD";
      const path = join(
        dir,
        `${String(process.pid)}-${id.replace(/\W/g, "")}-${randomUUID().slice(0, 8)}`,
      );
      await git(repo, ["worktree", "add", "--detach", path, start]);
      const dispose = async () => {
        await git(repo, ["worktree", "remove", "--force", path]).catch(() =>
          rm(path, { recursive: true, force: true }),
        );
      };
      let inTree: (args: string[]) => Promise<string>;
      let base: string;
      let skipped: number;
      try {
        const gitDir = (
          await git(path, ["rev-parse", "--absolute-git-dir"])
        ).trim();
        inTree = (args) =>
          git(path, [
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            `--git-dir=${gitDir}`,
            `--work-tree=${path}`,
            ...(args[0] === "diff"
              ? ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)]
              : args),
          ]);
        const untracked = (
          await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"])
        )
          .split("\0")
          .filter(Boolean);
        skipped = Math.max(0, untracked.length - maxUntracked);
        for (const file of untracked.slice(0, maxUntracked))
          await cp(join(repo, file), join(path, file), {
            force: true,
            verbatimSymlinks: true,
          }).catch(() => undefined);
        await inTree(["add", "-A"]);
        await inTree([
          "-c",
          "user.name=yada",
          "-c",
          "user.email=yada@localhost",
          "commit",
          "--allow-empty",
          "--no-verify",
          "-qm",
          "base",
        ]);
        base = (await inTree(["rev-parse", "HEAD"])).trim();
        const earlier = from && changes.get(from)?.patch;
        if (earlier) await apply(path, earlier);
      } catch (error) {
        await dispose();
        throw error;
      }
      const real = await realpath(root);
      return {
        path: join(path, inside),
        skipped,
        finish: async () => {
          await inTree(["add", "-A"]);
          const patch = await inTree(["diff", "--cached", "--binary", base]);
          if (!patch.trim()) return "The sub-agent made no file changes.";
          const paths = (
            await inTree([
              "diff",
              "--cached",
              "--no-renames",
              "--name-only",
              "-z",
              base,
            ])
          )
            .split("\0")
            .filter(Boolean);
          const files = paths.map((file) =>
            join(root, relative(real, join(repo, file))),
          );
          const preview = await inTree(["diff", "--cached", base]);
          changes.set(id, { patch, preview, files, paths });
          const stat = await inTree(["diff", "--cached", "--stat", base]);
          return `Its changes are in a separate worktree and not in the project yet:\n${stat.trimEnd()}\nApply them with apply_agent_changes (id ${id}) after checking them.`;
        },
        dispose,
      };
    },
    async apply(id: string) {
      const change = changes.get(id);
      if (!change) throw new Error(`No changes from sub-agent ${id}`);
      const repo = await top();
      await mkdir(dir, { recursive: true });
      const file = join(dir, `patch-${randomUUID()}`);
      const env = {
        ...process.env,
        LC_ALL: "C",
        GIT_INDEX_FILE: join(dir, `index-${randomUUID()}`),
      };
      const inRepo = (args: string[]) =>
        run("git", args, { cwd: repo, env, maxBuffer: 64 * 1024 * 1024 });
      await writeFile(file, change.patch);
      let conflicts: string[] = [];
      try {
        // A scratch index matching the working tree lets --3way merge without touching the user's staging.
        await inRepo([
          "update-index",
          "--add",
          "--remove",
          "--",
          ...change.paths,
        ]);
        await inRepo(["-c", "core.quotePath=false", "apply", "--3way", file]);
      } catch (error) {
        const stderr = String((error as { stderr?: unknown }).stderr);
        const real = await realpath(root);
        const binary = new Set(
          [
            ...stderr.matchAll(
              /^warning: Cannot merge binary files: (.+) \(ours vs\. theirs\)$/gm,
            ),
          ].map((match) => match[1]),
        );
        conflicts = [...stderr.matchAll(/^U (.+)$/gm)].map(
          ([, path = ""]) =>
            relative(real, join(repo, path)) +
            (binary.has(path) ? " (binary, kept the project's version)" : ""),
        );
        if (!conflicts.length) throw error;
      } finally {
        await rm(file, { force: true });
        await rm(env.GIT_INDEX_FILE, { force: true });
      }
      changes.delete(id);
      return conflicts;
    },
  };
}
