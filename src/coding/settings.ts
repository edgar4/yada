import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";

const rules = z.array(z.string()).default([]);
const schema = z.looseObject({
  mode: z.enum(["ask", "auto-edit", "auto", "read-only", "plan"]).optional(),
  permissions: z
    .looseObject({ allow: rules, deny: rules })
    .default({ allow: [], deny: [] }),
  trusted: z.array(z.string()).default([]),
});
type Settings = z.infer<typeof schema>;

const globalFile = (home: string) => join(home, "settings.json");
const projectFile = (root: string) => join(root, ".yada", "settings.json");
const shell = /[;&|`$<>(){}\n\\]/;

async function read(path: string): Promise<Settings> {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return "{}";
    throw error;
  });
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error(
      `Invalid settings in ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

async function update(path: string, change: (settings: Settings) => void) {
  const settings = await read(path);
  change(settings);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  await rename(temporary, path);
}

export async function loadSettings(root: string, home: string) {
  const shared = resolve(projectFile(root)) === resolve(globalFile(home));
  const global = await read(globalFile(home));
  const project = shared ? undefined : await read(projectFile(root));
  const trusted = shared || global.trusted.includes(resolve(root));
  const untrusted =
    !trusted &&
    project &&
    (project.mode !== undefined || project.permissions.allow.length > 0)
      ? project
      : undefined;
  return {
    mode: (trusted ? project?.mode : undefined) ?? global.mode,
    allow: [
      ...global.permissions.allow,
      ...(trusted ? (project?.permissions.allow ?? []) : []),
    ],
    deny: [...global.permissions.deny, ...(project?.permissions.deny ?? [])],
    untrusted,
  };
}

export const trustProject = (root: string, home: string) =>
  update(globalFile(home), (settings) => {
    settings.trusted = [...new Set([...settings.trusted, resolve(root)])];
  });

export async function saveRule(root: string, home: string, rule: string) {
  const { untrusted } = await loadSettings(root, home);
  const shared = resolve(projectFile(root)) === resolve(globalFile(home));
  await update(shared ? globalFile(home) : projectFile(root), (settings) => {
    settings.permissions.allow = [
      ...new Set([...settings.permissions.allow, rule]),
    ];
  });
  if (!shared && !untrusted) await trustProject(root, home);
}

export const ruleFor = (tool: string, args: unknown) => {
  const command = (args as { command?: unknown } | undefined)?.command;
  return tool === "bash" && typeof command === "string"
    ? `bash(${command})`
    : tool;
};

export function matches(
  rule: string,
  tool: string,
  args: unknown,
  root: string,
  deny = false,
) {
  const parsed = /^([^(]+?)\s*(?:\((.*)\))?$/s.exec(rule.trim());
  if (parsed?.[1] !== tool) return false;
  const pattern = parsed[2];
  if (pattern === undefined) return true;
  const fields = (args ?? {}) as { command?: unknown; path?: unknown };
  const value = tool === "bash" ? fields.command : fields.path;
  if (typeof value !== "string") return false;
  const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : undefined;
  const test = (text: string) =>
    prefix === undefined
      ? text === pattern
      : text.startsWith(prefix) &&
        (deny || tool !== "bash" || !shell.test(text.slice(prefix.length)));
  if (tool !== "bash") return test(relative(root, resolve(root, value)));
  return deny
    ? value.split(/[;&|\n]|\$\(|`/).some((part) => test(part.trim()))
    : test(value.trim());
}
