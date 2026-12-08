import type { EvalSummary } from "./run.js";

export type EvalReport = Readonly<{
  provider?: string;
  model?: string | undefined;
  date?: string;
  runs?: number;
  scenarios: readonly EvalSummary[];
}>;
export type Thresholds = Readonly<{
  maxPassRateDrop?: number;
  maxCostIncrease?: number;
}>;

const percent = (rate: number) => `${String(Math.round(rate * 100))}%`;
const perRun = (item: EvalSummary) =>
  item.costMicros === undefined
    ? undefined
    : Math.round(item.costMicros / item.runs);
const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function compareReports(
  baseline: EvalReport,
  current: EvalReport,
  thresholds: Thresholds = {},
): string[] {
  const { maxPassRateDrop = 0, maxCostIncrease = 0.1 } = thresholds;
  return current.scenarios.flatMap((now) => {
    const before = baseline.scenarios.find(
      (item) => item.scenario === now.scenario,
    );
    if (!before)
      return now.passes < now.runs
        ? [
            `${now.scenario}: new scenario passed ${String(now.passes)} of ${String(now.runs)} runs`,
          ]
        : [];
    const regressions: string[] = [];
    if (before.passRate - now.passRate > maxPassRateDrop + 1e-9)
      regressions.push(
        `${now.scenario}: pass rate ${percent(before.passRate)} → ${percent(now.passRate)}`,
      );
    const was = perRun(before);
    const cost = perRun(now);
    if (was && cost !== undefined && cost > was * (1 + maxCostIncrease))
      regressions.push(
        `${now.scenario}: cost per run ${String(was)} → ${String(cost)} micros`,
      );
    return regressions;
  });
}

export function markdownReport(
  current: EvalReport,
  baseline?: EvalReport,
  thresholds?: Thresholds,
): string {
  const regressions = baseline
    ? compareReports(baseline, current, thresholds)
    : [];
  const priced = current.scenarios.some(
    (item) => item.costMicros !== undefined,
  );
  const rows = current.scenarios.map((now) => {
    const before = baseline?.scenarios.find(
      (item) => item.scenario === now.scenario,
    );
    return [
      cell(now.scenario),
      `${String(now.passes)}/${String(now.runs)}${before && before.passRate !== now.passRate ? ` (was ${percent(before.passRate)})` : ""}`,
      String(now.inputTokens + now.outputTokens),
      ...(priced
        ? [
            `${String(perRun(now) ?? "")}${before && perRun(before) !== undefined && perRun(before) !== perRun(now) ? ` (was ${String(perRun(before))})` : ""}`,
          ]
        : []),
      cell(now.failures.join("; ")),
    ];
  });
  const header = [
    "Scenario",
    "Passed",
    "Tokens",
    ...(priced ? ["Cost per run (micros)"] : []),
    "Failures",
  ];
  return [
    `### Evals${current.provider ? `: ${current.provider}${current.model ? ` ${current.model}` : ""}` : ""}`,
    "",
    baseline
      ? regressions.length
        ? `${String(regressions.length)} regression${regressions.length === 1 ? "" : "s"} against the baseline:\n\n${regressions.map((item) => `- ${cell(item)}`).join("\n")}`
        : "No regressions against the baseline."
      : `${String(current.scenarios.filter((item) => item.passes === item.runs).length)} of ${String(current.scenarios.length)} scenarios passed every run.`,
    "",
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
    "",
  ].join("\n");
}
