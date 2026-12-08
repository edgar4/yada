---
layout: doc
title: "Evals"
description: "Run fixture-based agent scenarios against the deterministic fake provider in CI or against a live model."
---

# Evals

Scenarios in `evals/scenarios.ts` describe an input, optional `history`, optional `run` settings (`limits`, `maxRounds`, `maxToolCalls`, `summarize`, passed to `run`), scripted tools, a deterministic fake-provider script and the [checks](#checks) in `expect`. Shipped scenarios cover tool error self-correction, multiple tools, approval suspension, skill reads, truncated long output, reasoning replay across tool rounds, parallel reads, delegation to parallel and background sub-agents and multimodal input. `build` receives the provider under test, for tools such as `delegateTool` that run their own model calls. `input` is a string or content parts.

## Checks

Every field of `expect` except `status` is optional. A scenario passes only when all of them hold.

| Field           | Fails when                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `status`        | the run ends with another status (`completed`, `failed`, `cancelled`, `awaiting_approval` or `reconciling`)            |
| `text`          | the run didn't complete or its final text doesn't contain this string, ignoring case                                   |
| `calls`         | the model made no call to one of these tools. `args` lists the keys that must match; other keys are ignored            |
| `notCalls`      | the model called one of these tools, matched the same way. Without `args`, any call to the tool fails                  |
| `maxRounds`     | the root run took more rounds (sub-agent rounds don't count)                                                           |
| `maxTokens`     | input plus output tokens of all calls to the provider under test exceed it, sub-agents and summaries included          |
| `maxCostMicros` | their cost exceeds it. It needs pricing (`--pricing` or `options.pricing`) and fails without it                        |
| `check`         | `check(outcome, calls)` returns or resolves to a failure message. `outcome` is the `RunResult`, `calls` the tool calls |
| `rubric`        | a grader model judges that the final answer doesn't meet this rubric. Only runs with a grader, so live runs only       |

The grader gets the rubric, the final answer and the tool calls, and replies with `{"pass", "reason"}`; the reason becomes the failure message. A reply without a verdict fails the check. With the fake provider there is no grader and `rubric` is skipped.

## Scenarios from traces

Turn a [recorded run](tracing.md) into a scenario, then edit `expect` to say what should have happened:

```sh
yada eval from-trace traces/run.jsonl --name "rejects unqualified candidate" --out evals/rejects-unqualified.ts
```

The generated module loads the trace by a path relative to the module (without `--out`, relative to the current directory, printed to stdout) and calls `traceScenario`:

```ts
import { fileURLToPath } from "node:url";
import { traceScenario } from "@edgaralochi/yada/evals";
import { readTrace } from "@edgaralochi/yada/trace";

const trace = await readTrace(
  fileURLToPath(new URL("../traces/run.jsonl", import.meta.url)),
);

export default traceScenario(trace, {
  name: "rejects unqualified candidate",
  expect: {
    status: "completed",
    notCalls: [{ name: "send_offer" }],
    rubric: "Explains which requirement the candidate misses",
  },
});
```

`traceScenario(trace, { name, expect? })` takes the root run of the trace:

- `input` from `run_started`, `history` and `system` from the first model request, and `run` from the recorded limits, raising `maxToolOutput` to the longest recorded output so it isn't truncated again.
- Tools from `replayTools(trace, { strict: false })`: the recorded tool specs, returning the recorded output for a call that matches by id or by name and arguments, and a `not_recorded` tool error otherwise.
- `fake` returns the recorded model responses in order, leaving out summary calls made before the first round.
- Without `expect`, the recorded status, final text and tool calls, which is what the generated module starts with.

Against the fake provider the scenario replays the recording, so it passes until you change `expect`. Against a live model it shows whether the model now does what `expect` describes, with the same tool outputs. Sub-agent tools are stubbed like the others: they return the sub-agent's recorded answer, and the sub-agent doesn't run. Runs resumed from a checkpoint or suspended for approval can't become scenarios.

## CI

`tests/evals.test.ts` runs every scenario against the fake provider as part of `npm test`. No credentials or network are used.

## Live runs

```sh
npm run evals -- --provider anthropic
npm run evals -- --provider openai --scenario "skill read"
```

`--provider` is required: `fake`, `anthropic`, `openai`, `gemini`, `deepseek` or `local`. Credentials and model come from the `YADA_LLM_*` variables described in [provider configuration](configuration.md) (a `.env` file is loaded if present); `YADA_LLM_PROVIDER` is set from the flag. The script prints a pass/fail table with input and output tokens per scenario and exits non-zero on any failure or when `--scenario` matches nothing. Live mode refuses to run when `CI` is set and is never invoked by the test suite.

Options:

- `--runs N` repeats every scenario N times (default 1).
- `--pricing <inputMicrosPer1k>,<outputMicrosPer1k>` adds a cost column in micros, the same units as `limits.pricing` in [operations](operations.md), and enables `maxCostMicros`. Cached tokens are priced as input in the cost column.
- `--out <file>` writes the report as JSON: provider, `YADA_LLM_MODEL`, date, runs and per-scenario `passes`, `runs`, `passRate`, token totals, `costMicros` and distinct failures.

Live runs grade `rubric` checks with the same provider and model. The exit code is 0 only when every run passed, 1 otherwise and 2 for invalid arguments.

To add a scenario, append to the `scenarios` array. Keep prompts explicit about which tool to use so live models behave predictably.

## Test your own agent

The runner is exported from `@edgaralochi/yada/evals`:

```ts
import { createFakeProvider } from "@edgaralochi/yada/providers";
import { runScenario, summarize, type Scenario } from "@edgaralochi/yada/evals";

const scenario: Scenario = {
  name: "greets",
  input: "Say hello",
  build: async () => ({ tools: [] }),
  fake: () => ({ content: "hello", toolCalls: [], finishReason: "stop" }),
  expect: { status: "completed", text: "hello" },
};
const result = await runScenario(scenario, createFakeProvider(scenario.fake));
console.table(summarize([result]));
```

Pass any provider from `createProvider` instead of the fake one to run against a live model. The optional third argument is the timeout in milliseconds (default 120000), the fourth `{ pricing, grader }` for `maxCostMicros` and `rubric`.

## MCP server qualification

`scripts/qualify-mcp.mjs` connects to the servers listed in a JSON file, discovers tools, optionally makes one read call, lists resources and prompts, and reports pass/fail with latency per step. It exits 1 if any step fails.

```sh
npm run qualify:mcp -- evals/mcp-servers.example.json --out mcp-results.json
```

The same check ships in the package CLI: `npx yada qualify-mcp servers.json --out results.json`.

The file is an array of `{ "server": <MCP config>, "call"?: { "tool", "args" }, "prompts"?: true }`. `server` is a normal [MCP server config](mcp.md) (`command`/`args` or `url`, `headers`, `resources`); `resources: true` runs `list_resources`, `call.tool` is the bare tool name. The example file lists only the in-repo fixture. Keep files for public servers (for example `npx -y <server-package>` or a streamable HTTP `url`) and any credentials outside the repository; do not commit tokens.
