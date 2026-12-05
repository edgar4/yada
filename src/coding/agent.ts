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
import { join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { ActionExecutor } from "../core/action.js";
import type { RunCheckpoint } from "../core/checkpoint.js";
import type {
  Content,
  ProviderAdapter,
  RunResult,
  Tool,
  Turn,
} from "../core/contracts.js";
import type { AgentEvent } from "../core/hooks.js";
import { computerSystem } from "../core/computer.js";
import { run } from "../core/runtime.js";
import { loadSkills } from "../skills/index.js";
import { codingSystem } from "./context.js";
import { codingTools } from "./tools.js";

export type PermissionMode =
  "ask" | "auto-edit" | "auto" | "read-only" | "plan";
export type Approval = "yes" | "no" | "always";
export type ApprovalRequest = Readonly<{ tool: string; preview: string }>;
export type Session = {
  id: string;
  root: string;
  title: string;
  updatedAt: string;
  messages: Turn[];
};

const planSystem = `Plan mode is on: you can read and search, but not edit files or run commands. Investigate what the request needs, then reply with a short numbered plan: the files to change, what changes in each, and the tests or commands that will verify it. Ask if the request is ambiguous. Do not make the changes yet; the user approves the plan first.`;
const sessionsDir = (home: string) => join(home, "sessions");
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
  approve: (request: ApprovalRequest) => Promise<Approval>;
  onEvent?: (event: AgentEvent) => void;
  mode?: PermissionMode;
  session?: Session;
  home?: string;
  tools?: readonly Tool[];
}) {
  const root = resolve(options.root);
  const home = options.home ?? defaultHome();
  const identity = { actorId: username(), tenantId: "local" };
  const skills = await loadSkills({
    directories: [
      join(root, ".claude", "skills"),
      join(root, ".agents", "skills"),
      join(home, "skills"),
    ],
    authorize: allow,
    lenient: true,
  });
  const system = [await codingSystem(root, home), skills.system]
    .filter(Boolean)
    .join("\n\n");
  const base = [...codingTools({ root }), ...skills.tools];
  let extra = options.tools ?? [];
  const allowed = new Set<string>();
  const changes: { path: string; before: string | undefined }[][] = [];
  let note = "";
  let mode = options.mode ?? "ask";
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
  const confirm = async (tool: string, preview: string, automatic = false) => {
    const answer =
      automatic || allowed.has(tool) || mode === "auto"
        ? "yes"
        : await options.approve({ tool, preview });
    if (answer === "always") allowed.add(tool);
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
      const editsProtected =
        ["edit_file", "write_file"].includes(tool.spec.name) &&
        protectedPath(
          relative(root, resolve(root, (call.args as { path: string }).path)),
        );
      const approved = await confirm(
        tool.spec.name,
        preview,
        mode === "auto-edit" && tool.spec.name !== "bash" && !editsProtected,
      );
      if (!approved)
        return JSON.stringify({
          error: "denied",
          message: queue.length
            ? "The user declined this action. Their instructions follow."
            : "The user declined this action. Ask what to do instead before trying again.",
        });
      if (queue.length) return skipped;
      if (["edit_file", "write_file"].includes(tool.spec.name)) {
        const path = resolve(root, (call.args as { path: string }).path);
        changes.at(-1)?.push({
          path,
          before: await readFile(path, "utf8").catch(() => undefined),
        });
      }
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
    return (await confirm(call.name, request.message)) && !queue.length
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
  return {
    root,
    warnings: skills.warnings,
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
    resume(next: Session) {
      session = next;
      allowed.clear();
      changes.length = 0;
    },
    clear() {
      session = fresh();
      allowed.clear();
      changes.length = 0;
    },
    async undo() {
      let group = changes.pop();
      while (group?.length === 0) group = changes.pop();
      if (!group) return [];
      for (const { path, before } of [...group].reverse())
        if (before === undefined) await rm(path, { force: true });
        else await writeFile(path, before);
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
      let last: RunCheckpoint | undefined;
      const tools = [...base, ...extra];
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
          mode === "plan" && planSystem,
        ]
          .filter(Boolean)
          .join("\n\n"),
        signal,
        history: session.messages,
        executeWrite,
        limits: { maxRounds: 200, maxToolCalls: 500, maxFailures: 10 },
        summarize: {},
        hooks: {
          onEvent: (event) => {
            options.onEvent?.(event);
            return undefined;
          },
        },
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
      return result;
    },
  };
}

export type CodingAgent = Awaited<ReturnType<typeof createCodingAgent>>;
