import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  agentControlTools,
  delegateTool,
  delegationSystem,
  loadAgentRoles,
  onRequestDelegation,
} from "../agents/index.js";
import type { ActionExecutor } from "../core/action.js";
import type { RunCheckpoint } from "../core/checkpoint.js";
import type {
  Content,
  ProviderAdapter,
  RunResult,
  Tool,
  Turn,
} from "../core/contracts.js";
import { composeHooks, type AgentEvent, type RunHooks } from "../core/hooks.js";
import { computerSystem } from "../core/computer.js";
import { contentText } from "../core/content.js";
import { run } from "../core/runtime.js";
import { readTool } from "../core/tool.js";
import { loadSkills } from "../skills/index.js";
import { codingSystem } from "./context.js";
import {
  loadSettings,
  matches,
  ruleFor,
  ruleTool,
  saveRule,
} from "./settings.js";
import { codingTools, truncate } from "./tools.js";
import { worktrees } from "./worktree.js";
import { writeTool } from "../core/action.js";

export type PermissionMode =
  "ask" | "auto-edit" | "auto" | "read-only" | "plan";
export type Approval = "yes" | "no" | "always" | "save";
export type ApprovalRequest = Readonly<{
  tool: string;
  preview: string;
  rule: string;
}>;
export type Session = {
  id: string;
  root: string;
  title: string;
  updatedAt: string;
  messages: Turn[];
};

const planSystem = `Plan mode is on: you can read and search, but not edit files or run commands. Investigate what the request needs, then reply with a short numbered plan: the files to change, what changes in each, and the tests or commands that will verify it. Ask if the request is ambiguous. Do not make the changes yet; the user approves the plan first.`;
const sessionsDir = (home: string) => join(home, "sessions");
const claudeTools: Record<string, string> = {
  Read: "read_file",
  Grep: "grep",
  Glob: "list_files",
  LS: "list_files",
  Edit: "edit_file",
  MultiEdit: "edit_file",
  Write: "write_file",
  Bash: "bash",
};
const allow = () => Promise.resolve(true);
const sessionSchema = z.object({
  id: z.string(),
  root: z.string(),
  title: z.string(),
  updatedAt: z.string(),
  messages: z.array(
    z.custom<Turn>(
      (turn) =>
        typeof turn === "object" &&
        turn !== null &&
        "role" in turn &&
        (turn.role === "user" ||
          turn.role === "assistant" ||
          turn.role === "tool"),
    ),
  ),
});
const username = () => {
  try {
    return userInfo().username;
  } catch {
    return process.env["USER"] ?? "local";
  }
};
export const localIdentity = () => ({
  actorId: username(),
  tenantId: "local",
});
const protectedPath = (path: string) =>
  path
    .split(sep)
    .some((part) => [".git", ".husky"].includes(part.toLowerCase()));

export async function listSessions(root: string, home = defaultHome()) {
  const files = await readdir(sessionsDir(home)).catch(() => []);
  const sessions = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map(async (file) => {
        try {
          const parsed = sessionSchema.safeParse(
            JSON.parse(await readFile(join(sessionsDir(home), file), "utf8")),
          );
          return parsed.success ? [parsed.data] : [];
        } catch {
          return [];
        }
      }),
  );
  return sessions
    .flat()
    .filter((session) => session.root === resolve(root))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function defaultHome() {
  return process.env["YADA_HOME"] ?? join(homedir(), ".yada");
}

const transcript = (messages: readonly Turn[]) =>
  messages
    .flatMap((turn) =>
      turn.role === "user"
        ? [`User: ${contentText(turn.content)}`]
        : turn.role === "assistant" && turn.content
          ? [`Yada: ${turn.content}`]
          : [],
    )
    .join("\n\n");

export function settled(messages: readonly Turn[]): Turn[] {
  const answered = new Set(
    messages.flatMap((turn) => (turn.role === "tool" ? [turn.toolCallId] : [])),
  );
  const broken = messages.findIndex(
    (turn) =>
      turn.role === "assistant" &&
      turn.toolCalls.some((call) => !answered.has(call.id)),
  );
  return broken === -1 ? [...messages] : messages.slice(0, broken);
}

export async function createCodingAgent(options: {
  root: string;
  provider: ProviderAdapter;
  providerFor?: (model: string) => ProviderAdapter;
  approve: (request: ApprovalRequest) => Promise<Approval>;
  onEvent?: (event: AgentEvent) => void;
  hooks?: RunHooks;
  onWarning?: (message: string) => void;
  mode?: PermissionMode;
  session?: Session;
  home?: string;
  tools?: readonly Tool[];
}) {
  const root = resolve(options.root);
  const withHooks = (hooks: RunHooks) =>
    options.hooks ? composeHooks(hooks, options.hooks) : hooks;
  const home = options.home ?? defaultHome();
  const identity = localIdentity();
  const settings = await loadSettings(root, home);
  const skills = await loadSkills({
    directories: [
      join(root, ".claude", "skills"),
      join(root, ".agents", "skills"),
      join(home, "skills"),
    ],
    authorize: allow,
    lenient: true,
  });
  const loaded = await loadAgentRoles([
    join(root, ".yada", "agents"),
    join(root, ".claude", "agents"),
    join(home, "agents"),
  ]);
  const aliased = (names: readonly string[]) =>
    names.map((name) => claudeTools[name] ?? name);
  const roles = loaded.roles.map((role) => ({
    ...role,
    ...(role.tools && { tools: aliased(role.tools) }),
    ...(role.disallowedTools && {
      disallowedTools: aliased(role.disallowedTools),
    }),
  }));
  const system = [await codingSystem(root, home), skills.system]
    .filter(Boolean)
    .join("\n\n");
  const earlier = async () =>
    (await listSessions(root, home)).filter((item) => item.id !== session.id);
  const find = async (id: string) => {
    const found = (await earlier()).find((item) => item.id === id);
    if (!found) throw new Error(`No earlier session ${id} in this directory`);
    return found;
  };
  let turn: { resume?: Session } = {};
  const shared = [...codingTools({ root }), ...skills.tools];
  const trees = worktrees(root, home);
  const base = [
    ...shared,
    writeTool({
      name: "apply_agent_changes",
      description:
        "Apply the file changes a sub-agent made in its own copy of the project. Check its report first.",
      version: "1",
      input: z.strictObject({ id: z.string() }),
      authorize: allow,
      prepare: ({ id }) => {
        const patch = trees.patch(id);
        if (!patch) throw new Error(`No changes from sub-agent ${id}`);
        return Promise.resolve({
          preview: `Files:\n${trees
            .files(id)
            .map((path) => `  ${relative(root, path)}`)
            .join("\n")}\n\n${trees.preview(id) ?? ""}`,
          version: patch.length.toString(),
        });
      },
      execute: async ({ id }) => {
        const conflicts = await trees.apply(id);
        return conflicts.length
          ? `Applied the changes from sub-agent ${id}, but these files were also changed in the project and could not be merged cleanly: ${conflicts.join(", ")}. Check them and resolve any conflict markers.`
          : `Applied the changes from sub-agent ${id}.`;
      },
    }),
    readTool({
      name: "sessions",
      description:
        "List your earlier sessions in this directory, newest first, or read one by id. Use it when the user asks about a previous session.",
      input: z.strictObject({ id: z.string().optional() }),
      authorize: allow,
      execute: async ({ id }) => {
        if (id) return truncate(transcript((await find(id)).messages));
        const past = await earlier();
        return past.length
          ? past
              .slice(0, 20)
              .map(
                (item) =>
                  `${item.id} · ${item.updatedAt.slice(0, 16).replace("T", " ")} · ${item.title || "(untitled)"}`,
              )
              .join("\n")
          : "No earlier sessions in this directory.";
      },
    }),
    readTool({
      name: "resume_session",
      description:
        "Continue an earlier session by id when the user asks to resume it. The switch happens once your reply ends, so read the session first and reply with a short recap of where it left off.",
      input: z.strictObject({ id: z.string() }),
      authorize: allow,
      execute: async ({ id }) => {
        const found = await find(id);
        turn.resume = found;
        return `Switching to "${found.title || "(untitled)"}" after this reply.`;
      },
    }),
  ];
  let extra = options.tools ?? [];
  const allowed = new Set<string>();
  const changes: { path: string; before: Buffer | undefined }[][] = [];
  let note = "";
  let mode = options.mode ?? settings.mode ?? "ask";
  const readOnly = () => mode === "read-only" || mode === "plan";
  let provider = options.provider;
  let session: Session = options.session ?? fresh();
  let queue: {
    id: string;
    content: string;
    done: (consumed: boolean) => void;
  }[] = [];
  let active = false;
  function fresh(): Session {
    return {
      id: randomUUID(),
      root,
      title: "",
      updatedAt: new Date().toISOString(),
      messages: [],
    };
  }
  const denied = (
    { name, args }: { name: string; args: unknown },
    base = root,
  ) => settings.deny.some((rule) => matches(rule, name, args, base, true));
  const guard =
    (base = root) =>
    (call: { name: string; args: unknown }) =>
      denied(call, base)
        ? {
            deny: "A deny rule in the user's settings blocks this action. Do not try it another way; tell the user if it is needed.",
          }
        : undefined;
  const beforeTool = guard();
  let approvals: Promise<unknown> = Promise.resolve();
  const ask = (
    request: ApprovalRequest,
    signal?: AbortSignal,
    granted = () => false,
  ) => {
    const answer = approvals.then(() => {
      signal?.throwIfAborted();
      return granted() ? "yes" : options.approve(request);
    });
    approvals = answer.catch(() => undefined);
    return answer;
  };
  const worktreeAllowed = new Set<string>();
  const confirm = async (
    { name, args }: { name: string; args: unknown },
    preview: string,
    automatic = false,
    guarded = false,
    scope?: Set<string>,
    signal?: AbortSignal,
  ) => {
    const rule = ruleFor(name, args);
    const granted = () =>
      mode === "auto" ||
      (!guarded &&
        ((scope ?? allowed).has(name) ||
          settings.allow.some((item) => matches(item, name, args, root))));
    const answer =
      automatic || granted()
        ? "yes"
        : await ask({ tool: name, preview, rule }, signal, granted);
    if (scope && (answer === "always" || answer === "save")) {
      scope.add(name);
      return true;
    }
    if (answer === "always") allowed.add(name);
    if (answer === "save") {
      settings.allow.push(rule);
      await saveRule(root, home, rule).catch((error: unknown) => {
        options.onWarning?.(
          `Could not save ${rule}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    return answer !== "no";
  };
  const skipped = JSON.stringify({
    error: "skipped",
    message:
      "Not run: the user sent new instructions, which follow. Run it again only if it still fits them.",
  });
  const executeWrite: ActionExecutor = async (tool, call, signal, run) => {
    if (queue.length) return skipped;
    try {
      const { preview, version } = await tool.prepare(
        call.args,
        identity,
        signal,
      );
      const paths = ["edit_file", "write_file"].includes(tool.spec.name)
        ? [resolve(root, (call.args as { path: string }).path)]
        : tool.spec.name === "apply_agent_changes"
          ? trees.files((call.args as { id: string }).id)
          : [];
      if (
        tool.spec.name === "apply_agent_changes" &&
        paths.some((path) =>
          ["edit_file", "write_file"].some((name) =>
            denied({ name, args: { path } }),
          ),
        )
      )
        return JSON.stringify({
          error: "denied",
          message:
            "A deny rule in the user's settings blocks a file in these changes. Tell the user.",
        });
      const editsProtected = paths.some((path) =>
        protectedPath(relative(root, path)),
      );
      const approved = await confirm(
        call,
        preview,
        mode === "auto-edit" && tool.spec.name !== "bash" && !editsProtected,
        editsProtected,
        undefined,
        signal,
      );
      if (!approved)
        return JSON.stringify({
          error: "denied",
          message: queue.length
            ? "The user declined this action. Their instructions follow."
            : "The user declined this action. Ask what to do instead before trying again.",
        });
      if (queue.length) return skipped;
      signal.throwIfAborted();
      for (const path of paths)
        changes.at(-1)?.push({
          path,
          before: await readFile(path).catch(() => undefined),
        });
      return await tool.execute(call.args, {
        identity,
        signal,
        operationId: call.id,
        version,
        ...(run && { run }),
      });
    } catch (error) {
      signal.throwIfAborted();
      return JSON.stringify({
        error: "tool_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const isolatedWrite =
    (role: string, tree: string): ActionExecutor =>
    async (tool, call, signal, run) => {
      if (queue.length) return skipped;
      try {
        const { preview, version } = await tool.prepare(
          call.args,
          identity,
          signal,
        );
        const edit = ["edit_file", "write_file"].includes(tool.spec.name);
        const guarded =
          edit &&
          protectedPath(
            relative(tree, resolve(tree, (call.args as { path: string }).path)),
          );
        if (
          (!edit || guarded) &&
          !(await confirm(
            call,
            `[${role} sub-agent, in its own worktree]\n${preview}`,
            false,
            guarded,
            worktreeAllowed,
            signal,
          ))
        )
          return JSON.stringify({
            error: "denied",
            message: "The user declined this action.",
          });
        if (queue.length) return skipped;
        signal.throwIfAborted();
        return await tool.execute(call.args, {
          identity,
          signal,
          operationId: call.id,
          version,
          ...(run && { run }),
        });
      } catch (error) {
        signal.throwIfAborted();
        return JSON.stringify({
          error: "tool_failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };
  executeWrite.ask = (call) => async (request) => {
    const fields = Object.keys(
      (request.requestedSchema as { properties?: object }).properties ?? {},
    );
    if (fields.length || readOnly() || queue.length)
      return { action: "decline" };
    return (await confirm(call, request.message)) && !queue.length
      ? { action: "accept", content: {} }
      : { action: "decline" };
  };
  const save = async () => {
    session.updatedAt = new Date().toISOString();
    await mkdir(sessionsDir(home), { recursive: true });
    const file = join(sessionsDir(home), `${session.id}.json`);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(session), { mode: 0o600 });
    await rename(temporary, file);
  };
  const known = new Set([
    ...[...base, ...extra].map((tool) => tool.spec.name),
    "agent",
    "apply_agent_changes",
    "wait_agents",
    "list_agents",
    "stop_agent",
    "computer",
    "browser",
  ]);
  const unknown = [...settings.allow, ...settings.deny].filter(
    (rule) => !known.has(ruleTool(rule)?.[1] ?? ""),
  );
  function resume(next: Session) {
    session = next;
    allowed.clear();
    worktreeAllowed.clear();
    trees.clear();
    changes.length = 0;
  }
  return {
    root,
    warnings: [
      ...skills.warnings,
      ...loaded.warnings,
      ...roles.flatMap((role) =>
        role.tools?.length && !role.tools.some((name) => known.has(name))
          ? [
              `Agent ${role.name} lists no tools yada has: ${role.tools.join(", ")}`,
            ]
          : [],
      ),
      ...settings.warnings,
      ...(unknown.length
        ? [`Unknown tools in permission rules: ${unknown.join(", ")}`]
        : []),
      ...(settings.untrusted
        ? [
            `Ignored the allow rules and mode in ${join(root, ".yada", "settings.json")} until you trust this project`,
          ]
        : []),
    ],
    sessions: () => listSessions(root, home),
    get session() {
      return session;
    },
    get mode() {
      return mode;
    },
    set mode(next: PermissionMode) {
      mode = next;
    },
    get tools() {
      return extra;
    },
    get agents() {
      return roles;
    },
    set tools(next: readonly Tool[]) {
      for (const tool of extra) allowed.delete(tool.spec.name);
      extra = next;
    },
    get provider() {
      return provider;
    },
    set provider(next: ProviderAdapter) {
      provider = next;
    },
    resume,
    clear() {
      session = fresh();
      allowed.clear();
      worktreeAllowed.clear();
      trees.clear();
      changes.length = 0;
    },
    async undo() {
      let group = changes.pop();
      while (group?.length === 0) group = changes.pop();
      if (!group) return [];
      for (const { path, before } of [...group].reverse())
        if (before === undefined) await rm(path, { force: true });
        else {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, before);
        }
      const paths = [...new Set(group.map(({ path }) => relative(root, path)))];
      note += `[The user reverted your file changes from an earlier turn to: ${paths.join(", ")}]\n`;
      return paths;
    },
    execute(next: Exclude<PermissionMode, "plan">, signal: AbortSignal) {
      mode = next;
      return this.send(
        "The plan is approved. Carry it out, then run the checks it names.",
        signal,
      );
    },
    get running() {
      return active;
    },
    steer(content: string): Promise<boolean> {
      return new Promise((done) => {
        if (active) queue.push({ id: randomUUID(), content, done });
        else done(false);
      });
    },
    async send(input: Content, signal: AbortSignal): Promise<RunResult> {
      if (!session.title && typeof input === "string")
        session.title = input.slice(0, 80);
      if (note && typeof input === "string") {
        input = note + input;
        note = "";
      }
      changes.push([]);
      const started = session.messages.length;
      const current: typeof turn = (turn = {});
      let last: RunCheckpoint | undefined;
      const tools = [
        ...base,
        ...extra,
        delegateTool({
          provider,
          ...(options.providerFor && { providerFor: options.providerFor }),
          tools: [...shared, ...extra].filter((tool) => !tool.spec.native),
          roles,
          system: `Working directory: ${root}`,
          hooks: withHooks({ beforeTool }),
          ...(!readOnly() && {
            isolate: async ({ id, from, role }) => {
              const tree = await trees.create(id, from);
              return {
                tools: [
                  ...codingTools({ root: tree.path }),
                  ...skills.tools,
                  ...extra.filter(
                    (tool) => tool.effect === "read" && !tool.spec.native,
                  ),
                ],
                system: `Working directory: ${tree.path}\nThis is your own git worktree, a copy of the project made for this task: edit files and run commands here, and nowhere else. Earlier messages may mention another copy at a different path; it is gone, so use this one. Ignored files such as dependencies and .env are not copied.${tree.skipped ? ` Only the first 1000 untracked files were copied; ${String(tree.skipped)} more were left out.` : ""} Your changes stay here until the agent that started you applies them, so finish with a short summary of what you changed and how you checked it.`,
                executeWrite: isolatedWrite(role, tree.path),
                hooks: withHooks({ beforeTool: guard(tree.path) }),
                finish: tree.finish,
                dispose: tree.dispose,
              };
            },
          }),
        }),
        ...agentControlTools(),
      ];
      active = true;
      const result = await run({
        provider,
        tools: readOnly()
          ? tools.filter((tool) => tool.effect === "read")
          : tools,
        identity,
        input,
        system: [
          system,
          tools.some((tool) => tool.spec.native) && computerSystem,
          settings.autoDelegate ? delegationSystem : onRequestDelegation,
          mode === "plan" && planSystem,
        ]
          .filter(Boolean)
          .join("\n\n"),
        signal,
        history: session.messages,
        executeWrite,
        limits: { maxRounds: 200, maxToolCalls: 500, maxFailures: 10 },
        summarize: {},
        hooks: withHooks({
          onEvent: (event) => {
            options.onEvent?.(event);
            return undefined;
          },
          beforeTool,
        }),
        drainSteering: () => Promise.resolve(queue),
        persist: (checkpoint) => {
          last = checkpoint;
          const steered = new Set(checkpoint.steered);
          for (const item of queue) if (steered.has(item.id)) item.done(true);
          queue = queue.filter((item) => !steered.has(item.id));
          return Promise.resolve();
        },
      }).finally(() => {
        active = false;
        for (const item of queue) item.done(false);
        queue = [];
      });
      session.messages = settled(
        last?.messages ?? [
          ...session.messages,
          { role: "user", content: input },
        ],
      );
      if (
        result.status === "completed" &&
        session.messages.at(-1)?.role !== "assistant"
      )
        session.messages.push({
          role: "assistant",
          content: result.text,
          toolCalls: [],
        });
      await save();
      const next = current.resume;
      if (next && result.status === "completed") {
        const left = session.id;
        resume({
          ...next,
          messages: [
            ...next.messages,
            { role: "user", content: input },
            { role: "assistant", content: result.text, toolCalls: [] },
          ],
        });
        await save();
        if (!started)
          await rm(join(sessionsDir(home), `${left}.json`), { force: true });
      }
      return result;
    },
  };
}

export type CodingAgent = Awaited<ReturnType<typeof createCodingAgent>>;
