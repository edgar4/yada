---
layout: doc
title: "Tracing"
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

`model` is written to the trace header. Yada can't read the model name from the adapter, so pass it yourself. It is optional.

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

const recorder = recordingHooks(recordSink(storage.traces), {
  redact: redactKeys(["email", "phone"]),
});
const profiles = { default: { provider, tools, system, hooks: recorder } };
```

One recorder serves every run of the profile, and each run gets its own trace under the run's identity. `storage.traces` has:

- `list(identity)`: the actor's traces as `{ id, startedAt }`.
- `read(identity, id)`: the trace's lines, ready for `readTrace`.
- `delete(identity, id)`: deletes one trace.
- `append(identity, id, entry)`: used by `recordSink`.

Each step is its own encrypted record, so recording never rewrites earlier steps. Traces are included in backups and key rotation like every other record. `storage.retention.eraseActor(identity)` deletes all of the actor's traces. `eraseConversation` doesn't, because a trace isn't linked to a conversation. Traces never expire on their own, so delete the ones you no longer need.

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

| Field         | Meaning                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `format`      | Always `"yada-trace"`                                                                             |
| `version`     | Always `1`                                                                                        |
| `traceId`     | Random UUID                                                                                       |
| `yadaVersion` | Yada package version that wrote the trace                                                         |
| `provider`    | Provider adapter name of the top-level run                                                        |
| `model`       | The `model` recording option, if set                                                              |
| `systemHash`  | SHA-256 (hex) of the run's `system` option, before any hook changed it                            |
| `tools`       | Full tool specs of the top-level run: `name`, `description`, `parameters` (JSON Schema), `native` |
| `startedAt`   | Milliseconds since the epoch                                                                      |

Every step has `type`, a `seq` that starts at 1 and increases, the `runPath` of its run (`[]` for the top-level run) and `at`, the time in milliseconds since the epoch when the step started. Steps of one run are in the order the runtime produced them. Steps of parallel sub-agents are interleaved.

| `type`        | Fields                                                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_started` | `provider` (adapter name), `input` (the run's input), `resumed` (started from a checkpoint)                                                                                                                                                                                 |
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

## Read a trace

```ts
import { readTrace } from "@edgaralochi/yada/trace";

const { header, steps } = await readTrace("traces/run.jsonl");
const stored = await readTrace(await storage.traces.read(identity, id));
```

`readTrace` takes a file path or an array of lines. It checks every line against the version 1 schemas. It rejects other formats or versions, a `seq` that doesn't increase, and steps whose `keep` or tool names point to steps that aren't in the trace. Model steps come back with their full `messages` and full tool specs, without `keep`.

## Custom sinks

A sink is `{ write(entry, { id, identity }) }`. `id` is the trace ID and `identity` the identity of the top-level run. Each trace calls `write` one entry at a time, in order: the header first, then steps by `seq`. It may return a promise.
