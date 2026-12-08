import { createInterface } from "node:readline";
import { styleText } from "node:util";
import type { Approval, CodingAgent } from "../coding/agent.js";
import type { RunResult } from "../core/contracts.js";
import type { AgentEvent } from "../core/hooks.js";
import {
  callSummary,
  failureText,
  help,
  planModes,
  planQuestion,
  printable,
  resultSummary,
} from "./format.js";
import type { Commands } from "./coding.js";
import { markdownStream, renderMarkdown } from "./markdown.js";

const write = (text: string) => process.stdout.write(text);

export function colorDiff(preview: string) {
  return printable(preview)
    .split("\n")
    .map((line) =>
      line.startsWith("+") && !line.startsWith("+++")
        ? styleText("green", line)
        : line.startsWith("-") && !line.startsWith("---")
          ? styleText("red", line)
          : styleText("dim", line),
    )
    .join("\n");
}

export function printer(markdown = false) {
  let streamed = false;
  let cause: string | undefined;
  const stream = markdownStream();
  const onEvent = (event: AgentEvent) => {
    if (event.type === "run_finished") cause = event.cause;
    else if (event.type === "text_delta") {
      streamed = true;
      write(markdown ? stream.push(event.delta) : event.delta);
    } else if (event.type === "model_finished") write(stream.end());
    else if (event.type === "tool_started")
      write(
        `${stream.end()}\n${styleText("cyan", "●")} ${callSummary(event.call)}\n`,
      );
    else if (event.type === "tool_finished")
      write(
        styleText(
          event.failed ? "red" : "dim",
          `  ⎿ ${resultSummary(event.content, event.failed)}\n`,
        ),
      );
  };
  return {
    onEvent,
    reset() {
      streamed = false;
      cause = undefined;
      stream.end();
    },
    final(text: string) {
      const rest = stream.end();
      if (!streamed) write(`${markdown ? renderMarkdown(text) : text}\n`);
      else write(markdown ? rest : "\n");
    },
    get streamed() {
      return streamed;
    },
    failure(result: RunResult) {
      return failureText("code" in result ? result.code : result.status, cause);
    },
  };
}

export async function printOnce(
  agent: CodingAgent,
  prompt: string,
  out: ReturnType<typeof printer>,
) {
  const controller = new AbortController();
  process.once("SIGINT", () => {
    controller.abort();
  });
  const result = await agent.send(prompt, controller.signal);
  if (result.status === "completed") {
    out.final(result.text);
    return 0;
  }
  console.error(out.failure(result));
  return 1;
}

export async function chat(
  agent: CodingAgent,
  out: ReturnType<typeof printer>,
  commands: Commands,
  initial?: string,
  input: NodeJS.ReadableStream = process.stdin,
) {
  let pending = initial;
  const rl = createInterface({ input, output: process.stdout });
  let controller: AbortController | undefined;
  let quitArmed = false;
  rl.on("SIGINT", () => {
    if (controller) {
      controller.abort();
      return;
    }
    if (quitArmed || !rl.line) rl.close();
    else {
      quitArmed = true;
      write("\n(press Ctrl+C again to quit)\n");
      rl.prompt();
    }
  });
  const lines: string[] = [];
  let draft = "";
  let waiting: ((line?: string) => void) | undefined;
  let closed = false;
  const deliver = (line: string) => {
    if (waiting) waiting(line);
    else lines.push(line);
  };
  const steer = (text: string) => {
    write(styleText("dim", "(queued)\n"));
    void agent.steer(text).then((consumed) => {
      if (consumed) return;
      if (waiting && !controller) rl.write(text);
      else draft = [draft, text].filter(Boolean).join(" ");
    });
  };
  const interactive = "isTTY" in input && input.isTTY === true;
  rl.on("line", (line) => {
    const text = line.trim();
    if (!interactive || !agent.running || waiting) deliver(line);
    else if (text.startsWith("/")) {
      lines.push(text);
      write(styleText("dim", "(runs after the agent stops)\n"));
    } else if (text) steer(text);
  });
  rl.once("close", () => {
    closed = true;
    waiting?.();
  });
  const ask = (prompt: string, signal?: AbortSignal, fresh = false) => {
    if (closed || (!fresh && lines.length))
      return Promise.resolve(fresh ? undefined : lines.shift());
    rl.setPrompt(prompt);
    rl.prompt();
    if (!fresh && draft) {
      rl.write(draft);
      draft = "";
    }
    return new Promise<string | undefined>((done) => {
      waiting = (line) => {
        waiting = undefined;
        done(line);
      };
      signal?.addEventListener("abort", () => waiting?.(), { once: true });
    });
  };
  commands.setApprover(async ({ tool, preview, rule }) => {
    write(`\n${colorDiff(preview)}\n`);
    const answer = (
      (await ask(
        styleText(
          "yellow",
          `Allow ${tool}? [y]es / [n]o / [a]lways this session / [d]on't ask again for ${printable(rule)}, or say what to do instead: `,
        ),
        controller?.signal,
        true,
      )) ?? ""
    ).trim();
    const choice = (
      {
        y: "yes",
        yes: "yes",
        a: "always",
        always: "always",
        d: "save",
        n: "no",
        no: "no",
        "": "no",
      } as Record<string, Approval>
    )[answer.toLowerCase()];
    if (choice) return choice;
    steer(answer);
    return "no";
  });
  write(
    styleText("bold", "Yada") +
      styleText(
        "dim",
        ` · ${agent.root} · mode ${agent.mode} · /help for commands\n`,
      ),
  );
  for (;;) {
    const line = pending ?? (await ask(styleText("cyan", "\n› ")));
    if (line === undefined) break;
    pending = undefined;
    quitArmed = false;
    const input = line.trim();
    if (!input) continue;
    if (input.startsWith("/")) {
      const reply = await commands.run(input, help);
      if (reply === null) break;
      write(`${reply}\n`);
      continue;
    }
    controller = new AbortController();
    out.reset();
    write("\n");
    try {
      let result = await agent.send(input, controller.signal);
      while (result.status === "completed") {
        out.final(result.text);
        if (agent.mode !== "plan") break;
        write(`${styleText("dim", "─".repeat(40))}\n`);
        const choice = (
          (await ask(
            styleText("yellow", `${planQuestion}: `),
            controller.signal,
            true,
          )) ?? ""
        ).trim();
        if (!Object.hasOwn(planModes, choice)) {
          if (choice.toLowerCase() !== "n") pending = choice;
          break;
        }
        out.reset();
        write("\n");
        result = await agent.execute(
          planModes[choice as keyof typeof planModes],
          controller.signal,
        );
      }
      if (result.status !== "completed")
        write(styleText("red", `\n${out.failure(result)}\n`));
    } catch (error) {
      write(
        styleText(
          "red",
          `\n${error instanceof Error ? error.message : String(error)}\n`,
        ),
      );
    } finally {
      controller = undefined;
    }
  }
  rl.close();
}
