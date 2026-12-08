import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  compareReports,
  markdownReport,
  type EvalSummary,
} from "../src/entries/evals.js";
import { scenarios } from "../evals/scenarios.js";

const entry = (
  scenario: string,
  passes: number,
  costMicros?: number,
  failures: string[] = [],
): EvalSummary => ({
  scenario,
  runs: 4,
  passes,
  passRate: passes / 4,
  inputTokens: 100,
  outputTokens: 20,
  ...(costMicros === undefined ? {} : { costMicros }),
  failures,
});
const baseline = {
  scenarios: [entry("a", 4, 4000), entry("b", 3, 4000), entry("zero", 4, 0)],
};

it("flags pass rate drops, cost increases per run and failing new scenarios", () => {
  const current = {
    scenarios: [
      entry("a", 3, 4400),
      { ...entry("b", 6, 6800), runs: 6, passRate: 0.75 },
      entry("zero", 4, 400),
      entry("new", 3),
      entry("fine", 4),
    ],
  };
  expect(compareReports(baseline, current)).toEqual([
    "a: pass rate 100% → 75%",
    "b: cost per run 1000 → 1133 micros",
    "new: new scenario passed 3 of 4 runs",
  ]);
  expect(
    compareReports(
      { scenarios: [...baseline.scenarios, entry("new", 4)] },
      current,
      { maxPassRateDrop: 0.25, maxCostIncrease: 0.2 },
    ),
  ).toEqual([]);
  expect(
    compareReports(
      { scenarios: [entry("a", 4)] },
      { scenarios: [entry("a", 4, 9)] },
    ),
  ).toEqual([]);
});

it("writes a markdown summary for pull request comments", () => {
  const current = {
    provider: "anthropic",
    model: "m",
    scenarios: [
      entry("a|b", 3, 4800, ["no lookup call\nat all"]),
      entry("b", 3, 4000),
    ],
  };
  expect(markdownReport(current)).toBe(
    [
      "### Evals: anthropic m",
      "",
      "0 of 2 scenarios passed every run.",
      "",
      "| Scenario | Passed | Tokens | Cost per run (micros) | Failures |",
      "| --- | --- | --- | --- | --- |",
      "| a\\|b | 3/4 | 120 | 1200 | no lookup call at all |",
      "| b | 3/4 | 120 | 1000 |  |",
      "",
    ].join("\n"),
  );
  const compared = markdownReport(
    { scenarios: [entry("a", 3, 4800), entry("b", 3, 4000)] },
    baseline,
  );
  expect(compared).toContain(
    "2 regressions against the baseline:\n\n- a: pass rate 100% → 75%\n- a: cost per run 1000 → 1200 micros",
  );
  expect(compared).toContain(
    "| a | 3/4 (was 100%) | 120 | 1200 (was 1000) |  |",
  );
  expect(
    markdownReport(
      { scenarios: [entry("b", 4)] },
      { scenarios: [entry("b", 4)] },
    ),
  ).toBe(
    [
      "### Evals",
      "",
      "No regressions against the baseline.",
      "",
      "| Scenario | Passed | Tokens | Failures |",
      "| --- | --- | --- | --- |",
      "| b | 4/4 | 120 |  |",
      "",
    ].join("\n"),
  );
  expect(
    markdownReport(
      { scenarios: [entry("a", 2, 1)] },
      { scenarios: [entry("a", 3, 1)] },
    ),
  ).toContain("1 regression against");
});

const cli = (args: string[], env: Record<string, string> = {}) =>
  promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("../scripts/evals.mjs", import.meta.url)),
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );

it("compares against a baseline report and writes markdown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yada-evals-baseline-"));
  const file = (name: string) => join(dir, name);
  const report = (passRate: number) =>
    JSON.stringify({
      scenarios: scenarios.map((scenario) => ({
        ...entry(scenario.name, 4, 0),
        passRate,
      })),
    });
  await writeFile(file("good.json"), report(1));
  await writeFile(file("worse.json"), report(0));
  await writeFile(file("empty.json"), "{}");
  const ok = await cli([
    "--provider",
    "fake",
    "--pricing",
    "1,1",
    "--baseline",
    file("good.json"),
    "--markdown",
    file("summary.md"),
  ]);
  expect(ok.stdout).toContain("No regressions against");
  expect(await readFile(file("summary.md"), "utf8")).toContain(
    "No regressions against the baseline.",
  );
  await writeFile(
    file("better.json"),
    report(1).replaceAll('"costMicros":0', '"costMicros":-4'),
  );
  await expect(
    cli([
      "--provider",
      "fake",
      "--pricing",
      "1,1",
      "--baseline",
      file("better.json"),
    ]),
  ).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("cost per run -1 → 0 micros") as unknown,
  });
  for (const args of [
    ["--baseline", file("worse.json"), "--max-pass-drop", "2"],
    ["--baseline", "--markdown", file("x.md")],
    ["--baseline", file("missing.json")],
    ["--baseline", file("summary.md")],
    ["--baseline", file("empty.json")],
    ["--out"],
  ])
    await expect(cli(["--provider", "fake", ...args])).rejects.toMatchObject({
      code: 2,
    });
  await expect(
    cli(["--provider", "local", "--scenario", "multimodal", "--allow-ci"], {
      YADA_LLM_MODEL: "none",
      YADA_LLM_BASE_URL: "http://127.0.0.1:1/v1",
      CI: "true",
    }),
  ).rejects.toMatchObject({ code: 1 });
}, 60_000);
