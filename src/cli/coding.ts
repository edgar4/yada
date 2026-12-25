import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  createCodingAgent,
  defaultHome,
  listSessions,
  localIdentity,
  type Approval,
  type ApprovalRequest,
  type CodingAgent,
} from "../coding/agent.js";
import { loadSettings, trustProject } from "../coding/settings.js";
import {
  createProvider,
  providerConfigFromEnv,
  providerNames,
} from "../providers/config.js";
import { connectMcp } from "../connectors/mcp/index.js";
import { mcpServersFromEnv } from "../connectors/mcp/config.js";
import { reconnectingMcp } from "../connectors/mcp/reconnect.js";
import { chat, printer, printOnce } from "./chat.js";
import {
  computerKinds,
  isComputerKind,
  startComputer,
  type ComputerKind,
  type StartedComputer,
} from "./computer.js";
import { isMode, modes } from "./format.js";
import { fileSink, recordingHooks } from "../trace/recorder.js";

export type Commands = {
  approve: (request: ApprovalRequest) => Promise<Approval>;
  setApprover: (approver: Commands["approve"]) => void;
  run: (input: string, help: string) => Promise<string | null>;
  computer: (kind?: ComputerKind) => Promise<string>;
};

export const codingUsage = `Usage: yada [prompt] [options]
Starts the coding agent in the current directory.
  -p, --print <prompt>  run one prompt, print the answer and exit
  -c, --continue        resume the latest session for this directory
  --resume <id>         resume a session by id
  --mode <mode>         ${modes.join(", ")} (default: ask)
  --computer <kind>     ${computerKinds.join(" or ")}: let the agent use a screen
  --plain               use the line interface instead of the full-screen one
  --trace <directory>   record every turn as a trace file in this directory
Configure the model with YADA_LLM_PROVIDER, YADA_LLM_MODEL and YADA_LLM_API_KEY, in the environment or ~/.yada/.env. The first run asks for them. YADA_MCP_SERVERS adds MCP servers.`;

export function commands(
  agent: CodingAgent,
  config: ReturnType<typeof providerConfigFromEnv>,
  start: typeof startComputer = startComputer,
): Commands {
  let approver: Commands["approve"] = () => Promise.resolve("no");
  let computer: StartedComputer | undefined;
  const fixed = agent.tools;
  const setComputer = async (kind?: ComputerKind) => {
    agent.tools = fixed;
    const previous = computer;
    computer = undefined;
    await previous?.close();
    if (!kind) return "Computer off.";
    computer = await start(kind);
    agent.tools = [...fixed, ...computer.tools];
    return computer.note;
  };
  return {
    computer: setComputer,
    approve: (request) => approver(request),
    setApprover(next) {
      approver = next;
    },
    async run(input, help) {
      const [name, ...rest] = input.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      switch (name) {
        case "exit":
        case "quit":
          return null;
        case "help":
          return help;
        case "undo": {
          const paths = await agent.undo();
          return paths.length
            ? `Restored ${paths.join(", ")}.`
            : "No file changes to undo.";
        }
        case "clear":
          agent.clear();
          return "Started a new session.";
        case "mode":
          if (!isMode(arg))
            return `Mode is ${agent.mode}. Choose one of: ${modes.join(", ")}`;
          agent.mode = arg;
          return `Mode set to ${arg}.`;
        case "computer":
          if (arg === "off" || isComputerKind(arg))
            try {
              return await setComputer(arg === "off" ? undefined : arg);
            } catch (error) {
              return `Could not start the computer: ${error instanceof Error ? error.message : String(error)}`;
            }
          return `Computer is ${computer?.kind ?? "off"}. Choose one of: ${computerKinds.join(", ")}, off`;
        case "model":
          if (!arg) return "Usage: /model <name>";
          agent.provider = createProvider({ ...config, model: arg });
          return `Model set to ${arg}.`;
        case "agents":
          return [
            ...(agent.agents.some((role) => role.name === "general")
              ? []
              : ["general · General-purpose helper (built in)"]),
            ...agent.agents.map((role) => `${role.name} · ${role.description}`),
          ].join("\n");
        case "resume": {
          const sessions = await agent.sessions();
          const chosen = sessions[Number(arg) - 1];
          if (chosen) {
            agent.resume(chosen);
            return `Resumed "${chosen.title}" (${String(chosen.messages.length)} messages).`;
          }
          return sessions.length
            ? sessions
                .slice(0, 20)
                .map(
                  (session, index) =>
                    `${String(index + 1)}. ${session.title || "(untitled)"} · ${session.updatedAt.slice(0, 16).replace("T", " ")}`,
                )
                .join("\n")
            : "No sessions for this directory.";
        }
        default:
          return `Unknown command /${name ?? ""}. Type /help.`;
      }
    },
  };
}

async function prompt(question: string, secret = false) {
  let muted = false;
  const rl = createInterface({
    input: process.stdin,
    output: new Writable({
      write(chunk: Buffer, _encoding, done) {
        if (!muted) process.stderr.write(chunk);
        done();
      },
    }),
    terminal: true,
  });
  const answer = rl.question(question);
  muted = secret;
  const text = (await answer).trim();
  rl.close();
  if (secret) process.stderr.write("\n");
  return text;
}

export async function firstRun(file: string, ask: typeof prompt = prompt) {
  const provider =
    (await ask(`Model provider (${providerNames.join(", ")}) [anthropic]: `)) ||
    "anthropic";
  const local = provider === "ollama" || provider === "llamacpp";
  const compatible = provider === "openai-compatible";
  const settings = {
    YADA_LLM_PROVIDER: provider,
    ...(compatible && { YADA_LLM_BASE_URL: await ask("Base URL: ") }),
    ...((local || compatible) && { YADA_LLM_MODEL: await ask("Model: ") }),
    ...(!local && { YADA_LLM_API_KEY: await ask("API key: ", true) }),
  };
  Object.assign(process.env, settings);
  await mkdir(dirname(file), { recursive: true });
  await appendFile(
    file,
    Object.entries(settings)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
    { mode: 0o600 },
  );
}

export async function startCoding(argv: readonly string[]) {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          print: { type: "string", short: "p" },
          continue: { type: "boolean", short: "c" },
          resume: { type: "string" },
          mode: { type: "string" },
          computer: { type: "string" },
          plain: { type: "boolean" },
          trace: { type: "string" },
        },
      });
    } catch {
      throw new Error(codingUsage);
    }
  })();
  const mode =
    values.mode ?? (values.print === undefined ? undefined : "read-only");
  if (mode !== undefined && !isMode(mode)) throw new Error(codingUsage);
  if (values.computer !== undefined && !isComputerKind(values.computer))
    throw new Error(codingUsage);
  const envFile = join(defaultHome(), ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  if (
    !process.env["YADA_LLM_PROVIDER"]?.trim() &&
    values.print === undefined &&
    process.stdin.isTTY
  )
    await firstRun(envFile);
  const config = providerConfigFromEnv(process.env);
  const root = process.cwd();
  const identity = localIdentity();
  const servers = mcpServersFromEnv(process.env);
  const connected = await Promise.allSettled(
    servers.map((server) =>
      reconnectingMcp((signal) =>
        connectMcp(
          server,
          { identity, authorize: () => Promise.resolve(true) },
          signal,
        ),
      ),
    ),
  );
  const connections = connected.flatMap((result, index) => {
    if (result.status === "fulfilled") return [result.value];
    console.error(
      `MCP server ${servers[index]?.name ?? ""} is unavailable: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
    );
    return [];
  });
  const { untrusted, changed } = await loadSettings(root, defaultHome());
  if (untrusted && values.print === undefined && process.stdin.isTTY) {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    const sets = [
      untrusted.mode && `mode ${untrusted.mode}`,
      untrusted.permissions.allow.length &&
        `allow ${untrusted.permissions.allow.join(", ")}`,
    ].filter(Boolean);
    const answer = await rl.question(
      `.yada/settings.json here ${changed ? "changed since you trusted it and now sets" : "sets"} ${sets.join(" and ")}. Trust this project? [y/N] `,
    );
    rl.close();
    if (/^y(es)?$/i.test(answer.trim()))
      await trustProject(root, defaultHome());
  }
  const sessions =
    values.continue || values.resume ? await listSessions(root) : [];
  const session = values.resume
    ? sessions.find((item) => item.id === values.resume)
    : sessions[0];
  if (values.resume && !session)
    throw new Error(`No session ${values.resume} for this directory`);
  const out = printer(values.print === undefined && process.stdout.isTTY);
  const ref: { handlers?: Commands } = {};
  let listener: Parameters<typeof createCodingAgent>[0]["onEvent"] =
    out.onEvent;
  const agent = await createCodingAgent({
    root,
    provider: createProvider(config),
    providerFor: (model) => createProvider({ ...config, model }),
    tools: connections.flatMap((connection) => connection.tools),
    ...(mode && { mode }),
    ...(session ? { session } : {}),
    approve: (request) =>
      ref.handlers?.approve(request) ?? Promise.resolve("no"),
    onEvent: (event) => listener?.(event),
    ...(values.trace !== undefined && {
      hooks: recordingHooks(
        fileSink((traceId) => join(values.trace ?? "", `${traceId}.jsonl`)),
        {
          ...(config.model ? { model: config.model } : {}),
          onError: (error) => {
            console.error(
              `Trace not written: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        },
      ),
    }),
    onWarning: (message) => {
      console.error(message);
    },
  });
  if (agent.warnings.length)
    console.error(agent.warnings.join("; ").replaceAll(homedir(), "~"));
  const handlers = (ref.handlers = commands(agent, config));
  if (values.computer) console.error(await handlers.computer(values.computer));
  try {
    const prompt =
      values.print ?? (positionals.length ? positionals.join(" ") : undefined);
    if (values.print !== undefined || (prompt && !process.stdin.isTTY))
      return await printOnce(agent, prompt ?? "", out);
    if (!values.plain && process.stdout.isTTY && process.stdin.isTTY) {
      const tui = await import("./tui.js").catch((error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ERR_MODULE_NOT_FOUND"
        )
          return undefined;
        throw error;
      });
      if (tui) {
        listener = undefined;
        await tui.runTui(agent, handlers, prompt, (next) => {
          listener = next;
        });
        return 0;
      }
    }
    await chat(agent, out, handlers, prompt);
    return 0;
  } finally {
    await handlers.computer().catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
    });
    await Promise.allSettled(
      connections.map((connection) => connection.close()),
    );
  }
}
