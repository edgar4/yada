import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultHome } from "../coding/agent.js";
import { createProvider, providerConfigFromEnv } from "../providers/config.js";
import { readTrace } from "../trace/format.js";
import { fileSink, recordingHooks } from "../trace/recorder.js";
import { replayTrace } from "../trace/replay.js";
import { traceRows, traceSummary } from "./trace-view.js";

export const traceUsage = `Usage: yada trace show <trace.jsonl> [--pricing <inputMicrosPer1k>,<outputMicrosPer1k>]
       yada trace replay <trace.jsonl>
       yada trace fork <trace.jsonl> --at <round> [--system <file>] [--provider <name>] [--out <trace.jsonl>]
Show browses the rounds of a run. Replay checks that the recorded run still produces the same requests. Fork replays the rounds before --at, then continues with the live model.`;

export async function traceCommand(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        at: { type: "string" },
        system: { type: "string" },
        provider: { type: "string" },
        out: { type: "string" },
        pricing: { type: "string" },
      },
    });
  } catch {
    console.error(traceUsage);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, file, ...extra] = positionals;
  const { pricing, ...rest } = values;
  const [inputMicrosPer1k = NaN, outputMicrosPer1k = NaN] = (pricing ?? "")
    .split(",")
    .map(Number);
  if (
    !file ||
    extra.length ||
    !(
      (command === "replay" && !Object.keys(values).length) ||
      (command === "fork" && pricing === undefined) ||
      (command === "show" &&
        !Object.keys(rest).length &&
        (pricing === undefined ||
          (inputMicrosPer1k >= 0 && outputMicrosPer1k >= 0)))
    )
  ) {
    console.error(traceUsage);
    return 2;
  }
  const trace = await readTrace(file);
  if (command === "show") {
    const prices =
      pricing === undefined
        ? undefined
        : { inputMicrosPer1k, outputMicrosPer1k };
    const viewer =
      process.stdin.isTTY && process.stdout.isTTY
        ? await import("./trace-show.js").catch((error: unknown) => {
            if (
              error instanceof Error &&
              "code" in error &&
              error.code === "ERR_MODULE_NOT_FOUND"
            )
              return undefined;
            throw error;
          })
        : undefined;
    if (viewer) await viewer.showTrace(trace, prices);
    else
      for (const line of [
        ...traceSummary(trace, prices),
        ...traceRows(trace, "all", prices).flatMap((row) => row.lines),
      ])
        console.log(line.text);
    return 0;
  }
  if (command === "replay") {
    const { result, divergence } = await replayTrace(trace);
    if (divergence) {
      console.error(divergence.message);
      return 1;
    }
    console.log(`Replay matches the recording (${result.status}).`);
    return 0;
  }
  const rounds = trace.steps.filter(
    (step) => step.type === "round" && !step.runPath.length,
  ).length;
  const at = Number(values.at);
  if (!Number.isInteger(at) || at < 1 || at > rounds) {
    console.error(`--at must be a round from 1 to ${String(rounds)}`);
    return 2;
  }
  const envFile = join(defaultHome(), ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const provider = createProvider(
    providerConfigFromEnv({
      ...process.env,
      ...(values.provider ? { YADA_LLM_PROVIDER: values.provider } : {}),
    }),
  );
  const model = process.env.YADA_LLM_MODEL;
  const { result, divergence } = await replayTrace(trace, {
    fork: { at, provider },
    ...(values.system ? { system: await readFile(values.system, "utf8") } : {}),
    ...(values.out
      ? {
          hooks: recordingHooks(fileSink(values.out), {
            ...(model ? { model } : {}),
          }),
        }
      : {}),
  });
  if (divergence) {
    console.error(divergence.message);
    return 1;
  }
  console.log(
    result.status === "completed"
      ? result.text
      : `The run ended ${result.status === "failed" ? `with ${result.code}` : result.status}.`,
  );
  return result.status === "completed" ? 0 : 1;
}
