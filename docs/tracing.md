---
layout: doc
title: "Agent tracing and replay"
description: "Record every model request, model response, tool call and run event of a run as a JSONL trace you can inspect, replay and turn into evals."
---

# Tracing

`recordingHooks` from `@edgaralochi/yada/trace` records the full content of a run: every model request and response, every tool call with its arguments and output, and the run events. It writes a JSONL trace. [OpenTelemetry tracing](operations.md#telemetry-and-recovery) records only timings and token counts. A trace also holds prompts, arguments and tool output, so treat it like a checkpoint. Nothing is recorded unless you install the hooks.

## Record a run

```ts
import { composeHooks, run } from "@edgaralochi/yada";
import { fileSink, recordingHooks } from "@edgaralochi/yada/trace";

const recorder = recordingHooks(fileSink("traces/run.jsonl"), {
  model: process.env.YADA_LLM_MODEL,
  onError: (error) => console.error("trace write failed", error),
});
await run({ ...options, hooks: composeHooks(yourHooks, recorder) });
```

**Pass the recorder last to `composeHooks`.** `beforeModel` hooks run in order, each one getting the request the previous one returned, so only the last hook sees the request that is actually sent. If the recorder comes first, the trace holds the request before your hooks changed it.

`model` is written to the trace header. Yada can't read the model name from the adapter, so pass it yourself. It is optional. `runId` and `conversationId` label the trace, see [store traces in the database](#store-traces-in-the-database).

The terminal agent records every turn with `yada --trace <directory>`, one file per turn, named after its `traceId`.

Each top-level `run()` call becomes its own trace with a new `traceId`. A run that resumes from a checkpoint starts a new trace whose `run_started` step has `resumed: true`. When one recorder records several runs, give each trace its own file: `fileSink((traceId) => \`traces/${traceId}.jsonl\`)`. A string path appends every trace to the same file, and `readTrace`reads a file only if it holds exactly one trace.`fileSink` creates missing folders.

Writes happen in the background and never slow down the run. When a run finishes or suspends, the recorder waits for its pending writes, and `run()` waits up to 5 seconds for that. A sink that throws or rejects never changes the run's outcome. The error goes to `onError` and recording continues.

## Sub-agents

The parent's hooks don't apply inside a sub-agent, so pass the same recorder to `agentTool({ hooks })` or `delegateTool({ hooks })` as well. Child runs then go into the parent's trace. Their `runPath` is the parent's `runPath` plus the ID of the tool call that started them, so `["c1"]` is the sub-agent started by call `c1`, and `["c1", "k4"]` is a sub-agent that one started with call `k4`. This works for parallel, background and durable sub-agents. Isolated sub-agents use the hooks of their `Workspace` instead, so add the recorder there too. A sub-agent whose parent isn't recorded starts a trace of its own.

## Store traces in the database

For the service, write traces to the encrypted record store:

```ts
import {
  recordingHooks,
  recordSink,
  redactKeys,
} from "@edgaralochi/yada/trace";

const hooks = ({ runId, conversationId }) =>
  recordingHooks(recordSink(storage.traces), {
    runId,
    conversationId,
    redact: redactKeys(["email", "phone"]),
  });
const profiles = { default: { provider, tools, system, hooks } };
```

Each run gets its own trace under the run's identity. The `runId` and `conversationId` options go into the trace header and the trace list, so you can find the traces of a run and erase them with its conversation. A run that waits for an approval and then resumes records two traces with the same `runId`. A plain `hooks: recordingHooks(...)` works too, without those labels. `storage.traces` has:

- `list(identity)`: the actor's traces as `{ id, startedAt, runId?, conversationId? }`.
- `read(identity, id)`: the trace's lines, ready for `readTrace`.
- `delete(identity, id)`: deletes one trace.
- `append(identity, id, entry)`: used by `recordSink`.

Each step is its own encrypted record, so recording never rewrites earlier steps. Traces are included in backups and key rotation like every other record. `storage.retention.eraseActor(identity)` deletes all of the actor's traces, and `eraseConversation(identity, id)` deletes the traces recorded with that `conversationId`. Traces recorded without one, including those from earlier Yada versions, stay until `eraseActor` or `delete`. Traces never expire on their own, so delete the ones you no longer need.

## Redaction

`redact(step) => step` runs on every step before it reaches the sink. The header isn't passed to it, since it holds only tool schemas and a hash of the system prompt. If `redact` throws, that step is not written and `onError` is called. Unredacted data is never written as a fallback.

`redactKeys(keys)` returns a `redact` function. It replaces the value of every object key that matches one of `keys` (ignoring case) with `"[redacted]"`, at any depth, in:

- the run input
- tool call arguments and tool output
- request messages, including tool call arguments in assistant turns
- the model's response text and tool calls
- provider metadata on model responses and assistant turns
- the text and `data` of a completed result

It also parses and masks strings that hold JSON, such as tool output. In strings that aren't JSON as a whole, such as truncated tool output or the transcript of a summary request, it masks every `"key": value` pair. It does not touch free text (an email address inside a sentence), the system prompt or tool schemas. Write your own function for those and combine them: `redact: (step) => mine(redactKeys(["email"])(step))`. A model step holds only the messages added since the previous model step of the same run (see `keep` below), so each message passes through `redact` once.

## Format, version 1

A trace is a JSONL file: the header on line 1, then one step per line. Version 1 is a stable public contract, so traces committed as test fixtures keep working. A change that would break readers gets a new version. The zod schemas `traceHeaderSchema` and `traceStepSchema`, and the types `TraceHeader`, `TraceStep` and `TraceEntry`, are exported.

Header:

| Field            | Meaning                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| `format`         | Always `"yada-trace"`                                                                             |
| `version`        | Always `1`                                                                                        |
| `traceId`        | Random UUID                                                                                       |
| `yadaVersion`    | Yada package version that wrote the trace                                                         |
| `provider`       | Provider adapter name of the top-level run                                                        |
| `model`          | The `model` recording option, if set                                                              |
| `runId`          | The `runId` recording option, if set                                                              |
| `conversationId` | The `conversationId` recording option, if set                                                     |
| `systemHash`     | SHA-256 (hex) of the run's `system` option, before any hook changed it                            |
| `tools`          | Full tool specs of the top-level run: `name`, `description`, `parameters` (JSON Schema), `native` |
| `startedAt`      | Milliseconds since the epoch                                                                      |

Every step has `type`, a `seq` that starts at 1 and increases, the `runPath` of its run (`[]` for the top-level run) and `at`, the time in milliseconds since the epoch when the step started. Steps of one run are in the order the runtime produced them. Steps of parallel sub-agents are interleaved.

| `type`        | Fields                                                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_started` | `provider` (adapter name), `input` (the run's input), `resumed` (started from a checkpoint), and the run options `limits`, `maxRounds`, `maxToolCalls` and `summarize` (`keepTurns` only) when set                                                                          |
| `round`       | `round`, as in the `round_started` event                                                                                                                                                                                                                                    |
| `model`       | `purpose` (`"summary"` for summary calls), `request` (`system`, `keep`, `messages`, `tools`), `result` (the `ProviderResult`: `content`, `toolCalls`, `finishReason`, `usage`, `providerMetadata`), `durationMs`. `result` is missing when the call failed or was cancelled |
| `tool`        | `call` (`id`, `name`, `args`), `content` (the text the model received, after `afterTool` and truncation, images as `[image: mime]`), `failed`, `cause`, `error` (`code`, `delivery`), `durationMs`                                                                          |
| `suspended`   | `result`: `status` (`awaiting_approval` or `reconciling`) and `approvalId`                                                                                                                                                                                                  |
| `finished`    | `result` (the terminal result), `cause` (set for `dependency_failed`)                                                                                                                                                                                                       |

A model step records the request after every earlier hook changed it. Two rules keep traces small, and `readTrace` undoes both:

- `request.keep` is the number of leading messages that are the same as in the previous model step of the same `runPath`. `messages` holds only the rest. Without `keep`, `messages` is the full list.
- An entry in `request.tools` is just a name when its spec equals the last full spec written under that name (the header's `tools` count as written). Otherwise it is the full spec.

Tool output and images in messages are recorded in full, so traces of computer-use runs with screenshots get large.

Not recorded: streamed text deltas (only the final result), `steering_unconsumed` events and tool calls waiting for approval (the `suspended` step carries the approval ID). Tool `durationMs` is the time between the recorder receiving the `tool_started` and `tool_finished` events, so a slow `onEvent` hook placed before it can make the value less precise. Model `durationMs` is measured directly around the provider call. A run that throws instead of returning a result, for example on a checkpoint error, ends without a `finished` step. The model call in progress is then not recorded, and writes still pending can be lost if the process exits. If a write fails, its `seq` is missing from the trace. Later steps stay readable, because `keep` and tool names refer only to steps that were written.

## View a trace

```sh
yada trace show traces/run.jsonl --pricing 3000,15000
```

`show` lists the rounds of the run and its sub-agents. Each round shows the input and output tokens of its model calls, the cost when `--pricing <inputMicrosPer1k>,<outputMicrosPer1k>` is given (same units as `limits.pricing` in [operations](operations.md)), its number of tool calls and its duration. Expand a round to see what changed in the context since the previous round of the same run (turns added and removed, a changed system prompt or tool list), summary calls and the model's reply. Its tool calls are rows of their own: expand one to see its arguments, error and output.

Keys: ↑/↓ or `k`/`j` move, Enter or Space toggles, → expands, ← collapses, `q` or Esc quits. The interactive view needs a terminal and the optional `ink` and `react` packages, as for the [terminal agent](terminal.md#install-and-configure). Otherwise, for example when piped, `show` prints every round expanded.

## Read a trace

```ts
import { readTrace } from "@edgaralochi/yada/trace";

const { header, steps } = await readTrace("traces/run.jsonl");
const stored = await readTrace(await storage.traces.read(identity, id));
```

`readTrace` takes a file path or an array of lines. It checks every line against the version 1 schemas. It rejects other formats or versions, a `seq` that doesn't increase, and steps whose `keep` or tool names point to steps that aren't in the trace. Model steps come back with their full `messages` and full tool specs, without `keep`.

## Replay a run

`replayTrace(trace, options?)` runs a recorded run again with no model and no real tools. It uses the run's input, the history and system prompt from its first request, and its recorded limits, maxRounds, maxToolCalls and summarize settings. Model calls return the recorded responses in order, and tool calls return the recorded output. The result is `{ result, recorded, divergence }`.

Before each model call, the request is compared with the recorded one: `system`, `messages` and `tools`. At the first difference, the run stops (`result` is `cancelled`) and `divergence` is a `TraceDivergence`:

- `seq` is the recorded step that differs. It is missing when the new run made a model or tool call that the trace has no record of.
- `path` names the field, such as `request.messages[3].content`.
- `expected` holds the recorded value and `actual` the new one.
- `message` says the same in one line.

A tool call with no recorded result also diverges. So does a final result whose status, text or failure code differs from the recording. A recording that was cancelled or timed out replays up to the point where it stopped, then returns `cancelled` without a divergence. A recorded model call that failed for any other reason fails again. Replay raises `maxToolOutput` to the length of the longest recorded tool output, so output that was truncated once isn't truncated again. Summary calls made before the first round are skipped, because the recorded history is already summarized.

Pass what you changed to see whether it changes the agent's behaviour on a real run:

```ts
import { readTrace, replayTrace } from "@edgaralochi/yada/trace";

const trace = await readTrace("traces/failed-run.jsonl");
const { divergence } = await replayTrace(trace, {
  system: buildSystemPrompt(),
  tools: currentTools,
  hooks: currentHooks,
});
if (divergence) console.log(divergence.message);
```

`tools` supplies the tool specs to offer. Their output still comes from the trace, so `execute` never runs. `limits` replaces the recorded limits, and `identity` defaults to `{ actorId: "replay", tenantId: "replay" }`. `runPath` replays one sub-agent run on its own, for example `["c3"]`. A whole run replays its sub-agents as recorded tool results instead of running them.

The two pieces are exported separately too. `replayProvider(trace, { runPath?, fork?, onDivergence? })` is a provider built on `createFakeProvider`, and `replayTools(trace, { runPath?, tools?, strict?, onDivergence? })` returns the replaying tools. A tool's recorded output is matched by call ID, then by name and arguments. Failed calls are failed again, and sources are kept. Replay can't repeat everything:

- It rejects runs resumed from a checkpoint.
- It doesn't know the `output` schema. Pass the run's schema as `output` to get `data` and to replay validation retries.
- Hooks you don't pass again don't run. An `afterTool` hook you pass runs on recorded output that already went through the original hooks.
- Steering messages aren't replayed, so a run that was steered diverges where the message arrived.
- Background sub-agents replay only their `agent` and `wait_agents` results. A run that got the `[sub-agents still running]` reminder diverges there.
- A run that stopped for an approval replays up to the call that waited and returns the recorded suspension. Whatever happened after the approval is in the trace of the resumed run, which replay rejects.

## Fork a run

A fork replays the rounds before `at` from the recording and runs the rest with a live provider. A fix is tried on the exact situation that failed, without paying for the rounds before it:

```ts
const { result } = await replayTrace(trace, {
  fork: { at: 4, provider: createProvider(providerConfigFromEnv(process.env)) },
  system: fixedPrompt,
});
```

`at` is a round number of the run, as in the `round` steps. Summary calls in round `at` or later go to the live provider too. Until the fork goes live, the provider reports the replay's capabilities, and after that the live provider's. The replayed rounds still check `messages` and `tools`. They don't check `system`, because the new prompt applies to the replayed requests as well. After the fork, a tool call that matches a recorded one by name and arguments gets the recorded output. Any other call gets a `not_recorded` tool error, unless you pass real tools.

## Command line

```sh
yada trace show traces/run.jsonl
yada trace replay traces/run.jsonl
yada trace fork traces/run.jsonl --at 4 --system new-prompt.md --provider anthropic --out traces/fork.jsonl
```

`show` is described in [view a trace](#view-a-trace). `replay` prints whether the run still matches the recording, or the divergence. It exits 0 on a match, 1 on a divergence and 2 for invalid arguments. It uses the recorded system prompt and tool specs, so it shows whether the installed Yada version still produces the same requests. To check your own prompt and tool changes, use `replayTrace` in code.

`fork` continues from round `--at` with the model from your `YADA_LLM_*` configuration, in the environment or `~/.yada/.env`, and prints the final answer. `--provider` sets `YADA_LLM_PROVIDER`, `--system` reads the new system prompt from a file, and `--out` records the forked run as a new trace. Tools return recorded output as described above. It exits 0 when the run completes and 1 otherwise.

To turn a trace into an eval scenario, see [scenarios from traces](evals.md#scenarios-from-traces).

## Custom sinks

A sink is `{ write(entry, { id, identity }) }`. `id` is the trace ID and `identity` the identity of the top-level run. Each trace calls `write` one entry at a time, in order: the header first, then steps by `seq`. It may return a promise.
