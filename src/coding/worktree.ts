import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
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
    {
      patch: string;
      preview: string;
      files: string[];
      paths: string[];
      base: string;
      tree: string;
    }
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
          const tree = (await inTree(["write-tree"])).trim();
          changes.set(id, { patch, preview, files, paths, base, tree });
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
      const index = join(dir, `index-${randomUUID()}`);
      const inRepo = async (args: string[]) =>
        (
          await run("git", ["-c", "core.quotePath=false", ...args], {
            cwd: repo,
            env: {
              ...process.env,
              LC_ALL: "C",
              GIT_LITERAL_PATHSPECS: "1",
              GIT_INDEX_FILE: index,
            },
            maxBuffer: 64 * 1024 * 1024,
          })
        ).stdout;
      try {
        await inRepo(["read-tree", change.base]);
        await inRepo([
          "update-index",
          "--add",
          "--remove",
          "--",
          ...change.paths,
        ]);
        const ours = (await inRepo(["write-tree"])).trim();
        const output = await inRepo([
          "merge-tree",
          "--write-tree",
          "-z",
          "--name-only",
          `--merge-base=${change.base}`,
          ours,
          change.tree,
        ]).catch((error: unknown) => {
          const { code, stdout } = error as { code?: number; stdout?: string };
          if (code !== 1 || !stdout) throw error;
          return stdout;
        });
        const [merged = "", ...rest] = output.split("\0");
        const end = rest.indexOf("");
        const conflicted = rest.slice(0, Math.max(0, end));
        const kinds = new Map<string, string>();
        for (let i = end + 1; i < rest.length;) {
          const count = Number(rest[i]);
          if (!count) break;
          const type = rest[i + count + 1] ?? "";
          for (const path of rest.slice(i + 1, i + count + 1))
            if (
              type.startsWith("CONFLICT") &&
              kinds.get(path) !== "CONFLICT (binary)"
            )
              kinds.set(path, type);
          i += count + 3;
        }
        const written = (
          await inRepo([
            "diff-tree",
            "-r",
            "--no-renames",
            "--name-only",
            "-z",
            ours,
            merged,
          ])
        )
          .split("\0")
          .filter(Boolean);
        await inRepo(["read-tree", merged]);
        const present = new Set(
          (await inRepo(["ls-files", "-z", "--", ...written]))
            .split("\0")
            .filter(Boolean),
        );
        if (present.size)
          await inRepo(["checkout-index", "-f", "--", ...present]);
        for (const path of written) {
          if (present.has(path)) continue;
          await rm(join(repo, path), { force: true });
          let folder = dirname(join(repo, path));
          while (
            folder !== repo &&
            (await rmdir(folder).then(
              () => true,
              () => false,
            ))
          )
            folder = dirname(folder);
        }
        const labels = new RegExp(
          `^([<|>]{7}) (${ours}|${change.tree}|${change.base})`,
          "gm",
        );
        for (const path of conflicted.filter(
          (path) => present.has(path) && written.includes(path),
        )) {
          const file = join(repo, path);
          const text = await readFile(file, "latin1");
          const named = text.replace(
            labels,
            (_, marker: string, side: string) =>
              `${marker} ${side === ours ? "project" : side === change.tree ? "sub-agent" : "base"}`,
          );
          if (named !== text) await writeFile(file, named, "latin1");
        }
        const real = await realpath(root);
        changes.delete(id);
        return conflicted.map((path) => {
          const kind = kinds.get(path);
          const note =
            kind === "CONFLICT (binary)"
              ? "binary, kept the project's version"
              : kind === "CONFLICT (modify/delete)"
                ? written.includes(path)
                  ? "deleted in the project, restored the sub-agent's version"
                  : "deleted by the sub-agent, kept the project's version"
                : kind === "CONFLICT (contents)"
                  ? "conflict markers"
                  : (kind ?? "conflict");
          return `${relative(real, join(repo, path))} (${note})`;
        });
      } finally {
        await rm(index, { force: true });
      }
    },
  };
}
