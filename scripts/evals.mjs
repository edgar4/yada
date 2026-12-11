import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import {
  createFakeProvider,
  createProvider,
  providerConfigFromEnv,
} from "../src/index.ts";
import { runScenario, summarize } from "../src/evals/run.ts";
import { compareReports, markdownReport } from "../src/evals/report.ts";
import { scenarios } from "../evals/scenarios.ts";

const index = process.argv.indexOf("--provider");
const name = index === -1 ? undefined : process.argv[index + 1];
if (!name || name.startsWith("--")) {
  console.error(
    "Usage: npm run evals -- --provider <fake|anthropic|openai|gemini|deepseek|ollama|llamacpp|openai-compatible> [--scenario <name>] [--runs <n>] [--pricing <inputMicrosPer1k,outputMicrosPer1k>] [--out <file>] [--baseline <file>] [--max-pass-drop <0-1>] [--max-cost-increase <ratio>] [--markdown <file>] [--allow-ci]",
  );
  process.exit(2);
}
if (name !== "fake" && process.env.CI && !process.argv.includes("--allow-ci")) {
  console.error("Live evals are not allowed in CI");
  process.exit(2);
}
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const option = (flag) => {
  const at = process.argv.indexOf(flag);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--"))
    fail(`${flag} needs a value`);
  return value;
};
const runs = Number(option("--runs") ?? 1);
if (!Number.isInteger(runs) || runs < 1) {
  console.error("--runs must be a positive integer");
  process.exit(2);
}
const pricingArg = option("--pricing");
const [inputMicrosPer1k = NaN, outputMicrosPer1k = NaN] = (pricingArg ?? "")
  .split(",")
  .map(Number);
if (
  pricingArg !== undefined &&
  !(inputMicrosPer1k >= 0 && outputMicrosPer1k >= 0)
) {
  console.error("--pricing must be <inputMicrosPer1k>,<outputMicrosPer1k>");
  process.exit(2);
}
const pricing =
  pricingArg === undefined
    ? undefined
    : { inputMicrosPer1k, outputMicrosPer1k };
const threshold = (flag, max) => {
  const value = option(flag);
  if (value === undefined) return undefined;
  if (!(Number(value) >= 0 && Number(value) <= max))
    fail(`${flag} must be a number from 0${max === 1 ? " to 1" : ""}`);
  return Number(value);
};
const maxPassRateDrop = threshold("--max-pass-drop", 1);
const maxCostIncrease = threshold("--max-cost-increase", Infinity);
const thresholds = {
  ...(maxPassRateDrop !== undefined && { maxPassRateDrop }),
  ...(maxCostIncrease !== undefined && { maxCostIncrease }),
};
const baselineFile = option("--baseline");
let baseline;
try {
  baseline = baselineFile && JSON.parse(readFileSync(baselineFile, "utf8"));
} catch (error) {
  fail(`Can't read --baseline: ${String(error)}`);
}
if (baseline && !Array.isArray(baseline.scenarios))
  fail("--baseline is not an evals report");
const filter = process.argv.indexOf("--scenario");
const selected =
  filter === -1
    ? scenarios
    : scenarios.filter((s) => s.name === process.argv[filter + 1]);
if (!selected.length) {
  console.error("No scenario matches --scenario");
  process.exit(2);
}

const results = [];
for (let n = 0; n < runs; n++)
  for (const scenario of selected) {
    const live =
      name === "fake"
        ? undefined
        : createProvider(
            providerConfigFromEnv({ ...process.env, YADA_LLM_PROVIDER: name }),
          );
    results.push(
      await runScenario(
        scenario,
        live ?? createFakeProvider(scenario.fake),
        undefined,
        { ...(pricing && { pricing }), ...(live && { grader: live }) },
      ),
    );
  }
const summary = summarize(results, pricing);
console.table(
  summary.map((r) => ({
    scenario: r.scenario,
    passRate: `${r.passes}/${r.runs}`,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    ...(pricing && { costMicros: r.costMicros }),
    failures: r.failures.join("; "),
  })),
);
const report = {
  provider: name,
  model: process.env.YADA_LLM_MODEL,
  date: new Date().toISOString(),
  runs,
  scenarios: summary,
};
const out = option("--out");
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
const markdown = option("--markdown");
if (markdown)
  writeFileSync(markdown, markdownReport(report, baseline, thresholds));
if (!baseline) process.exit(results.every((r) => r.pass) ? 0 : 1);
const regressions = compareReports(baseline, report, thresholds);
console.log(
  regressions.length
    ? `Regressions against ${baselineFile}:\n${regressions.join("\n")}`
    : `No regressions against ${baselineFile}.`,
);
process.exit(regressions.length ? 1 : 0);
