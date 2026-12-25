import { Box, render, Static, Text, useApp, useInput, type Key } from "ink";
import { useEffect, useRef, useState } from "react";
import type {
  Approval,
  ApprovalRequest,
  CodingAgent,
} from "../coding/agent.js";
import type { RunResult } from "../core/contracts.js";
import type { AgentEvent } from "../core/hooks.js";
import { usageCostMicros } from "../core/limits.js";
import { pricingFromEnv } from "../providers/config.js";
import type { Commands } from "./coding.js";
import { markdownStream, renderMarkdown } from "./markdown.js";
import {
  callSummary,
  failureText,
  help,
  modes,
  planModes,
  planQuestion,
  printable,
  resultSummary,
} from "./format.js";

type Entry = Readonly<{
  id: number;
  kind: "banner" | "user" | "text" | "plan" | "tool" | "info" | "error";
  text: string;
  detail?: string;
  failed?: boolean;
}>;
type Pending = Readonly<{
  request: ApprovalRequest;
  resolve: (answer: Approval) => void;
}>;

const pauseMs = 500;
const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let nextId = 0;

function Diff({ preview }: { preview: string }) {
  return (
    <Box flexDirection="column">
      {printable(preview)
        .split("\n")
        .map((line, index) => (
          <Text
            key={index}
            {...(line.startsWith("+") && !line.startsWith("+++")
              ? { color: "green" }
              : line.startsWith("-") && !line.startsWith("---")
                ? { color: "red" }
                : { dimColor: true })}
          >
            {line || " "}
          </Text>
        ))}
    </Box>
  );
}

function Item({ entry }: { entry: Entry }) {
  switch (entry.kind) {
    case "banner":
      return (
        <Box borderStyle="round" borderColor="cyan" paddingX={1}>
          <Text>
            <Text bold color="cyan">
              Yada
            </Text>
            <Text dimColor> {entry.text}</Text>
          </Text>
        </Box>
      );
    case "user":
      return (
        <Box marginTop={1}>
          <Text color="cyan">› </Text>
          <Text bold>{entry.text}</Text>
        </Box>
      );
    case "tool":
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={entry.failed ? "red" : "green"}>● </Text>
            {entry.text}
          </Text>
          <Text color={entry.failed ? "red" : "gray"}> ⎿ {entry.detail}</Text>
        </Box>
      );
    case "error":
      return <Text color="red">{entry.text}</Text>;
    case "info":
      return <Text dimColor>{entry.text}</Text>;
    case "plan":
      return (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="cyan"
          paddingX={1}
          marginTop={1}
        >
          <Text bold color="cyan">
            Plan
          </Text>
          <Text>{renderMarkdown(entry.text)}</Text>
        </Box>
      );
    default:
      return (
        <Box marginTop={1}>
          <Text>{renderMarkdown(entry.text)}</Text>
        </Box>
      );
  }
}

function App(props: {
  agent: CodingAgent;
  commands: Commands;
  initial: string | undefined;
  subscribe: (listener: (event: AgentEvent) => void) => void;
  pricing: ReturnType<typeof pricingFromEnv>;
}) {
  const { agent, commands, pricing } = props;
  const { exit } = useApp();
  const [entries, setEntries] = useState<Entry[]>([
    {
      id: nextId++,
      kind: "banner",
      text: `${agent.root} · /help for commands`,
    },
  ]);
  const [stream, setStream] = useState("");
  const [running, setRunning] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<Pending>();
  const [planReady, setPlanReady] = useState(false);
  const [queued, setQueued] = useState<readonly Entry[]>([]);
  const [telling, setTelling] = useState(false);
  const [tokens, setTokens] = useState({ input: 0, output: 0, micros: 0 });
  const [mode, setMode] = useState(agent.mode);
  const [tick, setTick] = useState(0);
  const controller = useRef<AbortController>(undefined);
  const streamed = useRef("");
  const started = useRef(0);
  const live = useRef(markdownStream());
  const shown = useRef("");
  const draft = useRef("");
  const lastKey = useRef(0);
  const asked = useRef(0);
  const cause = useRef<string>(undefined);

  const add = (entry: Omit<Entry, "id">) => {
    setEntries((list) => [...list, { ...entry, id: nextId++ }]);
  };
  const flush = (kind: "text" | "plan" = "text") => {
    if (streamed.current.trim()) add({ kind, text: streamed.current.trim() });
    streamed.current = "";
    shown.current = "";
    live.current.end();
    setStream("");
  };

  useEffect(() => {
    commands.setApprover(
      (request) =>
        new Promise((resolve) => {
          asked.current = Date.now();
          setPending({ request, resolve });
        }),
    );
    props.subscribe((event) => {
      if (event.type === "text_delta") {
        streamed.current += event.delta;
        shown.current += live.current.push(event.delta);
        setStream(shown.current + live.current.partial);
      } else if (event.type === "tool_started") {
        flush();
        setRunning((map) =>
          new Map(map).set(event.call.id, callSummary(event.call)),
        );
      } else if (event.type === "tool_finished") {
        setRunning((map) => {
          const next = new Map(map);
          next.delete(event.call.id);
          return next;
        });
        add({
          kind: "tool",
          text: callSummary(event.call),
          detail: resultSummary(event.content, event.failed),
          failed: event.failed || event.content.startsWith('{"error"'),
        });
      } else if (event.type === "run_finished") {
        cause.current = event.cause;
      } else if (event.type === "model_finished" && event.usage) {
        const { usage } = event;
        setTokens((total) => ({
          input: total.input + usage.inputTokens,
          output: total.output + usage.outputTokens,
          micros:
            total.micros + (pricing ? usageCostMicros(pricing, usage) : 0),
        }));
      }
    });
    if (props.initial) void submit(props.initial);
  }, []);

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      setTick((value) => value + 1);
    }, 100);
    return () => {
      clearInterval(timer);
    };
  }, [busy]);

  async function submit(text: string) {
    const value = text.trim();
    if (!value) return;
    if (value.startsWith("/")) {
      const reply = await commands.run(value, help);
      if (reply === null) {
        exit();
        return;
      }
      setMode(agent.mode);
      add({ kind: "info", text: reply });
      return;
    }
    add({ kind: "user", text: value });
    await turn((signal) => agent.send(value, signal));
  }

  function steer(text: string) {
    const value = text.trim();
    if (!value) return;
    const entry: Entry = { id: nextId++, kind: "user", text: value };
    setQueued((list) => [...list, entry]);
    void agent.steer(value).then((consumed) => {
      setQueued((list) => list.filter((item) => item !== entry));
      if (consumed) {
        flush();
        add({ kind: "user", text: value });
      } else restore(value);
    });
  }

  function restore(text: string) {
    setInput((value) => [value, text].filter(Boolean).join(" "));
  }

  async function turn(start: (signal: AbortSignal) => Promise<RunResult>) {
    controller.current = new AbortController();
    started.current = Date.now();
    cause.current = undefined;
    setBusy(true);
    try {
      const result = await start(controller.current.signal);
      if (result.status === "completed") {
        if (!streamed.current && result.text) streamed.current = result.text;
        flush(agent.mode === "plan" ? "plan" : "text");
        setPlanReady(agent.mode === "plan");
      } else {
        flush();
        add({
          kind: "error",
          text: failureText(
            "code" in result ? result.code : result.status,
            cause.current,
          ),
        });
      }
    } catch (error) {
      flush();
      add({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      controller.current = undefined;
      setRunning(new Map());
      setBusy(false);
    }
  }

  const decidePlan = (choice: string) => {
    setPlanReady(false);
    if (!Object.hasOwn(planModes, choice)) return;
    const next = planModes[choice as keyof typeof planModes];
    add({ kind: "info", text: `Running the plan in ${next} mode` });
    setMode(next);
    void turn((signal) => agent.execute(next, signal));
  };

  const answer = (value: Approval) => {
    if (!pending) return;
    add({
      kind: "info",
      text:
        value === "save"
          ? `Allowed ${pending.request.rule} from now on in this project`
          : `${value === "no" ? "Declined" : "Allowed"} ${pending.request.tool}${value === "always" ? " for this session" : ""}`,
    });
    if (telling) {
      setInput(draft.current);
      setTelling(false);
    }
    setPending(undefined);
    pending.resolve(value);
  };

  const direct = () => {
    if (input.trim().startsWith("/")) {
      add({
        kind: "info",
        text: "Commands run after the agent stops; press Enter again then.",
      });
      return;
    }
    setInput("");
    steer(input);
  };

  const edit = (char: string, key: Key) => {
    if (key.backspace || key.delete) setInput((value) => value.slice(0, -1));
    else if (!key.ctrl && !key.meta && char)
      setInput((value) => value + char.replace(/\r?\n/g, " "));
  };

  useInput((char, key) => {
    const now = Date.now();
    const paused = now - Math.max(lastKey.current, asked.current) >= pauseMs;
    lastKey.current = now;
    if (pending && telling && !(key.ctrl && char === "c")) {
      if (key.escape) {
        setInput(draft.current);
        setTelling(false);
      } else if (key.return) {
        if (!input.trim()) return;
        steer(input);
        answer("no");
      } else edit(char, key);
      return;
    }
    if (pending) {
      const choice =
        paused && !input
          ? { y: "yes", n: "no", a: "always", d: "save", t: "tell" }[
              char.toLowerCase()
            ]
          : undefined;
      if (key.escape || (key.ctrl && char === "c")) answer("no");
      else if (choice === "tell") {
        draft.current = input;
        setInput("");
        setTelling(true);
      } else if (choice) answer(choice as Approval);
      else if (key.return) direct();
      else edit(char, key);
      if (key.ctrl && char === "c") controller.current?.abort();
      return;
    }
    if (planReady) {
      if (key.escape || (key.ctrl && char === "c")) decidePlan("n");
      else if (key.return) {
        const choice = input.trim();
        if (!choice) return;
        setInput("");
        decidePlan(choice);
        if (!Object.hasOwn(planModes, choice) && choice.toLowerCase() !== "n")
          void submit(choice);
      } else edit(char, key);
      return;
    }
    if (key.ctrl && char === "c") {
      if (controller.current) controller.current.abort();
      else if (input) setInput("");
      else exit();
    } else if (key.escape) controller.current?.abort();
    else if (key.tab && key.shift) {
      if (busy) return;
      agent.mode =
        modes[(modes.indexOf(agent.mode) + 1) % modes.length] ?? "ask";
      setMode(agent.mode);
    } else if (key.return) {
      if (busy) direct();
      else {
        setInput("");
        void submit(input);
      }
    } else edit(char, key);
  });

  const seconds = Math.floor((Date.now() - started.current) / 1000);
  const typing = !pending || telling;
  return (
    <Box flexDirection="column">
      <Static items={entries}>
        {(entry) => <Item key={entry.id} entry={entry} />}
      </Static>
      {stream ? (
        <Box marginTop={1}>
          <Text>{stream}</Text>
        </Box>
      ) : null}
      {[...running].map(([id, summary]) => (
        <Text key={id}>
          <Text color="yellow">{frames[tick % frames.length]} </Text>
          {summary}
        </Text>
      ))}
      {queued.map((entry) => (
        <Text key={entry.id} dimColor>
          {"  "}queued › {entry.text}
        </Text>
      ))}
      {pending ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginTop={1}
        >
          <Text bold>Allow {pending.request.tool}?</Text>
          <Diff preview={pending.request.preview} />
          <Text>
            <Text color="green">[y]es</Text> <Text color="red">[n]o</Text>{" "}
            <Text color="cyan">[a]lways this session</Text>{" "}
            <Text color="blue">
              [d]on&apos;t ask again for{" "}
              {printable(
                pending.request.rule.length > 60
                  ? `${pending.request.rule.slice(0, 59)}…`
                  : pending.request.rule,
              )}
            </Text>{" "}
            <Text color="magenta">[t]ell it what to do instead</Text>
          </Text>
          {telling ? (
            <Text dimColor>
              Type what to do instead · enter to send · esc to go back
            </Text>
          ) : Date.now() - lastKey.current < pauseMs ? (
            <Text dimColor>Keys go to your message until you pause</Text>
          ) : null}
        </Box>
      ) : null}
      {planReady ? (
        <Box
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginTop={1}
        >
          <Text>{planQuestion}</Text>
        </Box>
      ) : null}
      {busy && !pending && running.size === 0 ? (
        <Text color="yellow">
          {frames[tick % frames.length]} Thinking… {seconds}s · esc to stop ·
          enter to add direction
        </Text>
      ) : null}
      <Box
        borderStyle="round"
        borderColor={typing ? "cyan" : "gray"}
        paddingX={1}
        marginTop={1}
      >
        <Text color="cyan">› </Text>
        <Text>{input}</Text>
        {typing ? <Text inverse> </Text> : null}
      </Box>
      <Text dimColor>
        {" "}
        {agent.provider.name} · mode {mode} (shift+tab) ·{" "}
        {tokens.input.toLocaleString()} in / {tokens.output.toLocaleString()}{" "}
        out{pricing ? ` · cost ${(tokens.micros / 1e6).toFixed(4)}` : ""}
        {agent.session.title ? ` · ${agent.session.title.slice(0, 40)}` : ""}
      </Text>
    </Box>
  );
}

export async function runTui(
  agent: CodingAgent,
  commands: Commands,
  initial: string | undefined,
  subscribe: (listener: (event: AgentEvent) => void) => void,
) {
  const app = render(
    <App
      agent={agent}
      commands={commands}
      initial={initial}
      subscribe={subscribe}
      pricing={pricingFromEnv(process.env)}
    />,
    { exitOnCtrlC: false },
  );
  await app.waitUntilExit();
}
