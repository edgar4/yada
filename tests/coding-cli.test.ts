import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCodingAgent, createFakeProvider } from "../src/index.js";
import { chat, colorDiff, printer, printOnce } from "../src/cli/chat.js";
import { failureText } from "../src/cli/format.js";
import { commands, firstRun, startCoding } from "../src/cli/coding.js";
import { readTrace } from "../src/entries/trace.js";
import { call, gate, say } from "./helpers/fixtures.js";

vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: (text: string) => {
      output += text;
      return Promise.resolve("y");
    },
    close: () => undefined,
  }),
}));
vi.mock("../src/cli/tui.js", () => ({
  runTui: vi.fn(
    (
      _agent: unknown,
      _handlers: unknown,
      prompt: string | undefined,
      subscribe: (listener: (event: { type: string }) => void) => void,
    ) => {
      subscribe(() => undefined);
      output += `tui:${prompt ?? ""}`;
      return Promise.resolve();
    },
  ),
}));
const hello = () =>
  new Response(
    [
      { choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }] },
      {
        choices: [
          { index: 0, delta: { content: "lo" }, finish_reason: "stop" },
        ],
      },
    ]
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "m", ...chunk })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const modelSettings = [
  "YADA_LLM_PROVIDER",
  "YADA_LLM_BASE_URL",
  "YADA_LLM_MODEL",
  "YADA_LLM_API_KEY",
];
let root: string;
let output: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yada-cli-"));
  vi.stubEnv("YADA_HOME", await mkdtemp(join(tmpdir(), "yada-home-")));
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("chats, approves tools and runs commands in the line interface", async () => {
  const provider = createFakeProvider((_request, n) =>
    n === 1
      ? {
          content: "",
          toolCalls: [
            {
              id: "c1",
              name: "write_file",
              args: { path: "a.txt", content: "hi" },
            },
          ],
          finishReason: "tool_calls",
        }
      : say("done"),
  );
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider,
    approve: (request) => handlers.approve(request),
    onEvent: out.onEvent,
  });
  const handlers = commands(agent, {
    provider: "ollama",
    model: "m",
  });
  const input = new PassThrough();
  const done = chat(agent, out, handlers, "write a", input);
  await vi.waitFor(() => {
    expect(output).toContain("Allow write_file?");
  });
  input.write("d\n");
  await vi.waitFor(() => {
    expect(output).toContain("done");
  });
  expect(
    await readFile(join(root, ".yada", "settings.json"), "utf8"),
  ).toContain('"write_file"');
  input.write("/mode auto\n/exit\n");
  await done;
  expect(await readFile(join(root, "a.txt"), "utf8")).toBe("hi");
  expect(output).toContain("write_file(a.txt)");
  expect(output).toContain("+hi");
  expect(output).toContain("done");
  expect(output).toContain("Mode set to auto.");
});

it("asks to run a plan in the line interface", async () => {
  const provider = createFakeProvider((_request, n) =>
    say(["1. step", "1. revised", "1. shorter"][n - 1] ?? "ran"),
  );
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider,
    mode: "plan",
    approve: () => Promise.resolve("no"),
    onEvent: out.onEvent,
  });
  const input = new PassThrough();
  const done = chat(
    agent,
    out,
    commands(agent, { provider: "ollama", model: "m" }),
    "plan it",
    input,
  );
  await vi.waitFor(() => {
    expect(output).toContain("Run this plan?");
  });
  input.write("n\n");
  input.write("change it\n");
  await vi.waitFor(() => {
    expect(output).toContain("1. revised");
  });
  input.write("make it shorter\n");
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(3);
  });
  expect(provider.requests[2]?.messages.at(-1)).toEqual({
    role: "user",
    content: "make it shorter",
  });
  await vi.waitFor(() => {
    expect(output.split("Run this plan?")).toHaveLength(4);
  });
  input.write("3\n");
  await vi.waitFor(() => {
    expect(output).toContain("ran");
  });
  input.end();
  await done;
  expect(agent.mode).toBe("auto");
});

it("prints failures and stops at end of input", async () => {
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider: createFakeProvider(() => Promise.reject(new Error("boom"))),
    approve: () => Promise.resolve("no"),
    onEvent: out.onEvent,
  });
  await chat(
    agent,
    out,
    commands(agent, { provider: "ollama", model: "m" }),
    "go",
    Readable.from([]),
  );
  expect(output).toMatch(/boom|failed/);
  expect(output).toContain("The run failed: dependency_failed (Error: boom).");
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await printOnce(agent, "go", out)).toBe(1);
  expect(error).toHaveBeenCalledWith(
    "The run failed: dependency_failed (Error: boom).",
  );
  expect(colorDiff("+a\n-b\n c")).toContain("a");
});

it("runs one prompt from the command line", async () => {
  vi.stubEnv("YADA_LLM_PROVIDER", "ollama");
  vi.stubEnv("YADA_LLM_MODEL", "m");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(hello())),
  );
  vi.spyOn(process, "cwd").mockReturnValue(root);
  expect(await startCoding(["-p", "hi"])).toBe(0);
  expect(output).toContain("Hello");
  await expect(startCoding(["--bogus"])).rejects.toThrow("Usage: yada");
  await expect(startCoding(["--mode", "x"])).rejects.toThrow("Usage: yada");
  await expect(startCoding(["--resume", "nope"])).rejects.toThrow(
    "No session nope",
  );
  expect(await startCoding(["-c", "-p", "again"])).toBe(0);
  const traces = join(root, "traces");
  expect(await startCoding(["-p", "hi", "--trace", traces])).toBe(0);
  const [file] = await readdir(traces);
  const trace = await readTrace(join(traces, file ?? ""));
  expect(trace.header).toMatchObject({ provider: "ollama", model: "m" });
  expect(trace.steps.at(-1)).toMatchObject({
    type: "finished",
    result: { status: "completed", text: "Hello" },
  });
});

it("asks for the model settings on first run", async () => {
  for (const name of modelSettings) vi.stubEnv(name, "");
  const file = join(root, "home", ".env");
  const asked: [string, boolean | undefined][] = [];
  const answering =
    (answers: string[]) => (question: string, secret?: boolean) => {
      asked.push([question, secret]);
      return Promise.resolve(answers.shift() ?? "");
    };
  await firstRun(file, answering(["", "key-1"]));
  expect(await readFile(file, "utf8")).toBe(
    "YADA_LLM_PROVIDER=anthropic\nYADA_LLM_API_KEY=key-1\n",
  );
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(asked.at(-1)).toEqual(["API key: ", true]);
  expect(process.env["YADA_LLM_API_KEY"]).toBe("key-1");
  await firstRun(
    file,
    answering(["openai-compatible", "http://localhost:1/v1", "m", ""]),
  );
  await firstRun(file, answering(["ollama", "llama3"]));
  expect(await readFile(file, "utf8")).toContain(
    "YADA_LLM_PROVIDER=openai-compatible\nYADA_LLM_BASE_URL=http://localhost:1/v1\nYADA_LLM_MODEL=m\nYADA_LLM_API_KEY=\nYADA_LLM_PROVIDER=ollama\nYADA_LLM_MODEL=llama3\n",
  );
});

it("starts first-run setup in a terminal without a provider", async () => {
  for (const name of modelSettings) vi.stubEnv(name, "");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", {
    value: true,
    configurable: true,
  });
  try {
    await expect(startCoding([])).rejects.toThrow(
      "YADA_LLM_PROVIDER must be one of",
    );
  } finally {
    if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
  expect(output).toContain("Model provider (anthropic");
  expect(
    await readFile(join(process.env["YADA_HOME"] ?? "", ".env"), "utf8"),
  ).toBe("YADA_LLM_PROVIDER=y\nYADA_LLM_API_KEY=y\n");
});

it("offers MCP tools from YADA_MCP_SERVERS and skips servers that fail", async () => {
  vi.stubEnv("YADA_LLM_PROVIDER", "ollama");
  vi.stubEnv("YADA_LLM_MODEL", "m");
  vi.stubEnv(
    "YADA_MCP_SERVERS",
    JSON.stringify([
      {
        name: "local",
        command: process.execPath,
        args: [
          "--import",
          "tsx",
          fileURLToPath(new URL("./fixtures/mcp-server.ts", import.meta.url)),
        ],
        readTools: ["lookup"],
      },
      { name: "broken", command: join(root, "missing") },
    ]),
  );
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const fetchMock = vi.fn<
    (url: unknown, init?: { body?: unknown }) => Promise<Response>
  >(() => Promise.resolve(hello()));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  expect(await startCoding(["-p", "hi"])).toBe(0);
  const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
    tools: { function: { name: string } }[];
  };
  expect(request.tools.map((tool) => tool.function.name)).toContain(
    "local__lookup",
  );
  expect(errors).toHaveBeenCalledWith(
    expect.stringContaining("MCP server broken is unavailable"),
  );
}, 20_000);

it("opens the full-screen interface in a terminal", async () => {
  vi.stubEnv("YADA_LLM_PROVIDER", "ollama");
  vi.stubEnv("YADA_LLM_MODEL", "m");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  await mkdir(join(root, ".yada"));
  await writeFile(
    join(root, ".yada", "settings.json"),
    JSON.stringify({ mode: "auto-edit" }),
  );
  const tty = [process.stdout, process.stdin].map((stream) =>
    Object.getOwnPropertyDescriptor(stream, "isTTY"),
  );
  for (const stream of [process.stdout, process.stdin])
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  try {
    expect(await startCoding(["fix", "it"])).toBe(0);
  } finally {
    [process.stdout, process.stdin].forEach((stream, index) => {
      const descriptor = tty[index];
      if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  expect(output).toContain("sets mode auto-edit. Trust this project?");
  expect(output).toContain("tui:fix it");
  expect(
    await readFile(
      join(process.env["YADA_HOME"] ?? "", "settings.json"),
      "utf8",
    ),
  ).toContain(root);
});

it("waits for lines typed later", async () => {
  const input = new PassThrough();
  const provider = createFakeProvider((_request, n) =>
    n === 1
      ? {
          content: "",
          toolCalls: [{ id: "c1", name: "bash", args: { command: "echo" } }],
          finishReason: "tool_calls",
        }
      : say("ok"),
  );
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider,
    approve: (request) => handlers.approve(request),
    onEvent: out.onEvent,
  });
  const handlers = commands(agent, { provider: "ollama", model: "m" });
  const done = chat(agent, out, handlers, undefined, input);
  await vi.waitFor(() => {
    expect(output).toContain("›");
  });
  input.write("/help\n");
  await vi.waitFor(() => {
    expect(output).toContain("/undo");
  });
  input.write("run it\n");
  await vi.waitFor(() => {
    expect(output).toContain("Allow bash?");
  });
  input.write("n\n");
  await vi.waitFor(() => {
    expect(output).toContain("ok");
  });
  input.end();
  await done;
});

it("ignores input typed before the approval prompt", async () => {
  const input = new PassThrough();
  const provider = createFakeProvider((_request, n) =>
    n === 1
      ? {
          content: "",
          toolCalls: [
            {
              id: "c1",
              name: "write_file",
              args: { path: "a.txt", content: "hi" },
            },
          ],
          finishReason: "tool_calls",
        }
      : say("ok"),
  );
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider,
    approve: async (request) => {
      input.write("y\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return handlers.approve(request);
    },
    onEvent: out.onEvent,
  });
  const handlers = commands(agent, { provider: "ollama", model: "m" });
  const done = chat(agent, out, handlers, "write a", input);
  await vi.waitFor(() => {
    expect(output).toContain("Allow write_file?");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await expect(readFile(join(root, "a.txt"), "utf8")).rejects.toThrow();
  input.write("n\n");
  await vi.waitFor(() => {
    expect(output).toContain("ok");
  });
  input.end();
  await done;
  await expect(readFile(join(root, "a.txt"), "utf8")).rejects.toThrow();
});

async function plain(
  script: Parameters<typeof createFakeProvider>[0],
  isTTY = true,
) {
  const input = Object.assign(new PassThrough(), { isTTY });
  const provider = createFakeProvider(script);
  const out = printer();
  const agent = await createCodingAgent({
    root,
    provider,
    approve: (request) => handlers.approve(request),
    onEvent: out.onEvent,
  });
  const handlers = commands(agent, { provider: "ollama", model: "m" });
  const done = chat(agent, out, handlers, "go", input);
  return { input, provider, done };
}

it("takes direction while the agent works in the line interface", async () => {
  const first = gate();
  const { input, provider, done } = await plain(async (_request, n) => {
    if (n > 1) return say("done");
    await first.waiting;
    return call("bash", { command: "rm -rf x" });
  });
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(1);
  });
  input.write("also b\n/mode auto\n");
  await vi.waitFor(() => {
    expect(output).toContain("(runs after the agent stops)");
  });
  first.release();
  await vi.waitFor(() => {
    expect(output).toContain("Mode set to auto.");
  });
  input.end();
  await done;
  expect(output).toContain("(queued)");
  expect(output).not.toContain("Allow bash?");
  expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
    { role: "tool", content: expect.stringContaining("Not run") as string },
    { role: "user", content: "also b" },
  ]);
});

it("declines with typed instructions in the line interface", async () => {
  const { input, provider, done } = await plain((_request, n) =>
    n === 1 ? call("bash", { command: "rm -rf x" }) : say("done"),
  );
  await vi.waitFor(() => {
    expect(output).toContain("say what to do instead");
  });
  input.write("only x/tmp\n");
  await vi.waitFor(() => {
    expect(output).toContain("done");
  });
  input.end();
  await done;
  expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
    {
      role: "tool",
      content: expect.stringContaining("instructions follow") as string,
    },
    { role: "user", content: "only x/tmp" },
  ]);
});

it("keeps unread direction for the next prompt after a failed turn", async () => {
  const first = gate();
  const { input, provider, done } = await plain(async (_request, n) => {
    if (n > 1) return say("ok");
    await first.waiting;
    throw new Error("down");
  });
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(1);
  });
  input.write("later\n");
  first.release();
  await vi.waitFor(() => {
    expect(output).toContain("The run failed");
  });
  input.write("\n");
  await vi.waitFor(() => {
    expect(output).toContain("ok");
  });
  input.end();
  await done;
  expect(provider.requests[1]?.messages).toEqual([
    { role: "user", content: "go" },
    { role: "user", content: "later" },
  ]);
});

it("runs piped lines after the turn instead of steering it", async () => {
  const first = gate();
  const { input, provider, done } = await plain(async (_request, n) => {
    if (n === 1) await first.waiting;
    return say(`${String(n)}.`);
  }, false);
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(1);
  });
  input.write("next\n");
  first.release();
  await vi.waitFor(() => {
    expect(provider.requests).toHaveLength(2);
  });
  input.end();
  await done;
  expect(output).not.toContain("(queued)");
  expect(provider.requests[1]?.messages.slice(-2)).toMatchObject([
    { role: "assistant", content: "1." },
    { role: "user", content: "next" },
  ]);
});

it("shows control characters in previews as text", () => {
  const shown = colorDiff("a\rb\u001b[2K");
  expect(shown).toContain("\\u000d");
  expect(shown).toContain("\\u001b[2K");
  expect(shown).not.toContain("\r");
});

it("shows the provider message of a failed run", () => {
  const body = JSON.stringify(
    { error: { code: 503, message: "High demand.", status: "UNAVAILABLE" } },
    null,
    2,
  );
  expect(
    failureText(
      "dependency_failed",
      `ApiError: ${JSON.stringify({ error: { message: body, code: 503 } })}`,
    ),
  ).toBe("The run failed: dependency_failed (High demand.).");
});
