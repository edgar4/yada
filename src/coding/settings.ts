import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

const rules = z.array(z.string()).default([]);
const schema = z.looseObject({
  mode: z.enum(["ask", "auto-edit", "auto", "read-only", "plan"]).optional(),
  autoDelegate: z.boolean().optional(),
  permissions: z
    .looseObject({ allow: rules, deny: rules })
    .default({ allow: [], deny: [] }),
  trusted: z.record(z.string(), z.string()).default({}),
});
type Settings = z.infer<typeof schema>;

const globalFile = (home: string) => join(home, "settings.json");
const projectFile = (root: string) => join(root, ".yada", "settings.json");
const shell = /[;&|`$<>(){}\n\\]/;
const wrappers =
  /^(?:(?:then|do|else|elif|if|while|until|sudo|env|command|exec|nohup|time|nice|xargs)\s+|\w+=\S*\s+)+/;
const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function read(path: string) {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return "";
    throw error;
  });
  try {
    return { settings: schema.parse(JSON.parse(text || "{}")), text };
  } catch (error) {
    throw new Error(`Invalid settings in ${path}: ${message(error)}`, {
      cause: error,
    });
  }
}

async function update(path: string, change: (settings: Settings) => void) {
  const { settings } = await read(path);
  change(settings);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  await rename(temporary, path);
}

export async function loadSettings(root: string, home: string) {
  const shared = resolve(projectFile(root)) === resolve(globalFile(home));
  const { settings: global } = await read(globalFile(home));
  const warnings: string[] = [];
  let project: Settings | undefined;
  let hash = "";
  if (!shared)
    try {
      const found = await read(projectFile(root));
      project = found.settings;
      hash = digest(found.text);
    } catch (error) {
      warnings.push(`Ignored ${message(error)}`);
    }
  const trusted = shared || global.trusted[resolve(root)] === hash;
  const untrusted =
    !trusted &&
    project &&
    (project.mode !== undefined || project.permissions.allow.length > 0)
      ? project
      : undefined;
  return {
    mode: (trusted ? project?.mode : undefined) ?? global.mode,
    autoDelegate: project?.autoDelegate ?? global.autoDelegate ?? true,
    allow: [
      ...global.permissions.allow,
      ...(trusted ? (project?.permissions.allow ?? []) : []),
    ],
    deny: [...global.permissions.deny, ...(project?.permissions.deny ?? [])],
    untrusted,
    changed: !trusted && resolve(root) in global.trusted,
    warnings,
  };
}

export async function trustProject(root: string, home: string) {
  const { text } = await read(projectFile(root));
  await update(globalFile(home), (settings) => {
    settings.trusted = { ...settings.trusted, [resolve(root)]: digest(text) };
  });
}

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

export const ruleTool = (rule: string) =>
  /^([^(]+?)\s*(?:\((.*)\))?$/s.exec(rule.trim());

export function matches(
  rule: string,
  tool: string,
  args: unknown,
  root: string,
  deny = false,
) {
  const parsed = ruleTool(rule);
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
  if (tool !== "bash")
    return test(relative(root, resolve(root, value)).split(sep).join("/"));
  return deny
    ? test(value.trim()) ||
        value.split(/[;&|\n(){}`!]|\$\(/).some((part) =>
          test(
            part
              .trim()
              .replace(wrappers, "")
              .replace(/^\S*\/(?=\S)/, ""),
          ),
        )
    : test(value.trim());
}
