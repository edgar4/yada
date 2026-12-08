import type { Trace } from "../trace/format.js";
import {
  recordedHistory,
  recordedSettings,
  replayTools,
} from "../trace/replay.js";
import type { Scenario } from "./scenario.js";

export function traceScenario(
  trace: Trace,
  options: Readonly<{ name: string; expect?: Scenario["expect"] }>,
): Scenario {
  const steps = trace.steps.filter((step) => !step.runPath.length);
  const started = steps.find((step) => step.type === "run_started");
  if (started?.type !== "run_started")
    throw new Error("The trace has no root run");
  if (started.resumed)
    throw new Error("A run resumed from a checkpoint can't become a scenario");
  const end = [...steps]
    .reverse()
    .find((step) => step.type === "finished" || step.type === "suspended");
  if (end?.type === "suspended")
    throw new Error(
      "A run that suspended for approval can't become a scenario",
    );
  const recorded = end?.type === "finished" ? end.result : undefined;
  const all = steps.flatMap((step) => (step.type === "model" ? [step] : []));
  const models = all.slice(
    Math.max(
      0,
      all.findIndex((step) => !step.purpose),
    ),
  );
  const first = models[0];
  const history = recordedHistory(started, first);
  return {
    name: options.name,
    input: started.input,
    ...(history.length ? { history } : {}),
    run: recordedSettings(started, steps),
    build: () =>
      Promise.resolve({
        tools: replayTools(trace, { strict: false }),
        system: first?.request.system ?? "",
      }),
    fake: (_request, call) => {
      const result = models[call - 1]?.result;
      if (!result)
        throw new Error(
          `The trace has no response for model call ${String(call)}`,
        );
      return result;
    },
    expect: options.expect ?? {
      status: recorded?.status ?? "failed",
      ...(recorded?.status === "completed" ? { text: recorded.text } : {}),
      calls: steps.flatMap((step) =>
        step.type === "tool"
          ? [
              {
                name: step.call.name,
                args: step.call.args as Record<string, unknown>,
              },
            ]
          : [],
      ),
    },
  };
}
