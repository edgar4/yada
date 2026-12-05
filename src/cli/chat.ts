import { createInterface } from "node:readline";
import { styleText } from "node:util";
import type { Approval, CodingAgent } from "../coding/agent.js";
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
import { markdownLines, renderMarkdown } from "./markdown.js";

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
  let partial = "";
  let render = markdownLines();
  const line = (text: string, end: string) => {
    const shown = render(text);
    if (shown !== undefined) write(shown + end);
  };
  const flush = () => {
    if (partial) line(partial, "");
    partial = "";
  };
  const onEvent = (event: AgentEvent) => {
    if (event.type === "text_delta") {
      streamed = true;
      if (!markdown) return write(event.delta);
      const lines = (partial + event.delta).split("\n");
      partial = lines.pop() ?? "";
      for (const text of lines) line(text, "\n");
    } else if (event.type === "model_finished") flush();
    else if (event.type === "tool_started") {
      flush();
      write(`\n${styleText("cyan", "●")} ${callSummary(event.call)}\n`);
    } else if (event.type === "tool_finished")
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
      partial = "";
      render = markdownLines();
    },
    final(text: string) {
      flush();
      if (!streamed) write(markdown ? renderMarkdown(text) : text);
      write("\n");
    },
    get streamed() {
      return streamed;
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
  console.error(failureText("code" in result ? result.code : result.status));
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
  const unread: string[] = [];
  let draft = "";
  let waiting: ((line?: string) => void) | undefined;
  let closed = false;
  const deliver = (line: string) => {
    if (waiting) waiting(line);
    else lines.push(line);
  };
  const steer = (line: string) => {
    const text = line.trim();
    if (!text) return;
    if (text.startsWith("/")) {
      write("Commands run after the agent stops.\n");
      return;
    }
    write(styleText("dim", "(queued)\n"));
    void agent.steer(text).then((consumed) => {
      if (consumed) return;
      if (controller) unread.push(text);
      else deliver(text);
    });
  };
  rl.on("line", (line) => {
    if (controller && !waiting) steer(line);
    else deliver(line);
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
    if (draft) rl.write(draft);
    draft = "";
    return new Promise<string | undefined>((done) => {
      waiting = (line) => {
        waiting = undefined;
        done(line);
      };
      signal?.addEventListener("abort", () => waiting?.(), { once: true });
    });
  };
  commands.setApprover(async ({ tool, preview }) => {
    write(`\n${colorDiff(preview)}\n`);
    const answer = (
      (await ask(
        styleText(
          "yellow",
          `Allow ${tool}? [y]es / [n]o / [a]lways, or say what to do instead: `,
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
        n: "no",
        no: "no",
        "": "no",
      } as Record<string, Approval>
    )[answer.toLowerCase()];
    return choice ?? { instead: answer };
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
    let completed = false;
    try {
      let result = await agent.send(input, controller.signal);
      while (result.status === "completed") {
        out.final(result.text);
        if (agent.mode !== "plan" || unread.length) break;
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
      completed = result.status === "completed";
      if (!completed)
        write(
          styleText(
            "red",
            `\n${failureText("code" in result ? result.code : result.status)}\n`,
          ),
        );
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
    const left = unread.splice(0).join("\n");
    if (left && completed) pending = left;
    else if (left) draft = left.replaceAll("\n", " ");
  }
  rl.close();
}
