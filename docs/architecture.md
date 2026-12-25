---
layout: doc
title: "Runtime architecture"
description: "Understand Yada’s runtime boundaries, provider and tool contracts, authorization checks, execution limits and durable checkpoint behavior."
---

# Runtime architecture

Yada is a server-side TypeScript runtime. Applications compose a model adapter and read tools through `src/index.ts`.

## Boundaries

- `core` owns normalized messages, tool contracts, authorization, and bounded execution. It cannot import concrete providers or application integrations.
- `providers` translate model SDK messages into the core contract. Model credentials stay on the server.
- Applications supply authenticated actor and tenant identity, tool authorization, and typed handlers. Browser-supplied identity must be verified before invoking Yada. `authorize`, `execute` and `prepare` may return a value or a promise, and a run's `signal` is optional: without one it ends only by finishing or reaching a limit.

## Execution

Each run discovers authorized tools, invokes the provider, validates tool arguments, rechecks authorization, and returns tool results to the provider. Round and call limits bound execution.

Read-tool failures are returned to the model as a JSON tool result, `{"error": "<category>", "message": "..."}`, so it can self-correct.

- Categories: `unknown_tool` (unknown or unauthorized name), `invalid_arguments` (Zod issue paths and messages, never raw values) and `tool_failed` (generic text; dependency errors are not exposed).
- A read tool that exceeds its timeout (`limits.toolTimeoutMs`, default 120,000 ms; a tool may set its own `timeoutMs`) is aborted through its signal and returns the `timeout` category.
- `maxFailures` (3) consecutive failed rounds fail the run with `dependency_failed`; a round fails only when all of its calls failed, and the count is checked after the round, so the model sees the errors at least once. The count is stored in the checkpoint.
- Failed `tool_finished` events, and `run_finished` for `dependency_failed`, carry a `cause` (error class and message, long token-like strings redacted, at most 500 characters), also set as `tool.cause` and `run.cause` on tracing spans; the model never sees it.
- Write-tool errors, authorization revoked after a tool was offered or before a recovered call runs (`tool_denied`), and checkpoint errors remain terminal. Cancellation always yields `cancelled`.

Consecutive read-tool calls in one response run concurrently, up to `maxParallelTools`; write calls, and read tools marked `stateful` or `exclusive`, run alone, in order, and act as barriers. Tool messages are appended and failures counted in call order, and each result is checkpointed as soon as all earlier results exist, so a resumed run re-runs only reads without a stored result. A terminal failure or cancellation aborts the reads still in flight. Read tools marked `stateful` (such as [`computerTool`](computer.md)) run alone like writes; after one fails, later calls to the same tool in that response return `not_executed`, and a call recorded in the checkpoint's `started` list without a result returns `interrupted` on resume instead of running again.

The optional `drainSteering()` option returns `{ id, content }` messages at the top of each round, after pending tool calls and before limit checks. Each is appended as a user turn and its `id` recorded in the checkpoint (`steered`), so a redelivered message already checkpointed is skipped. `runTurns(messages, steered)` persists a completed run from its original input onward, including steering turns. The worker supplies it from the job's steering messages and marks them consumed after the checkpoint is saved. After a final text answer the runtime drains once more and continues the run if a message arrived. At `maxRounds` it does not drain; queued messages stay unconsumed and the run emits `steering_unconsumed` with their count. `steered` keeps every consumed id because it is also the dedupe list and the persisted-turn count.

Tool output over `maxToolOutput` (32,000) characters is truncated and ends with `…[truncated N chars]`. A call ID the provider reuses from an earlier round is rewritten to `<id>-r<round>`; duplicate IDs within one response fail with `invalid_response`.

Structured output: the `output` run option takes a Zod schema. The runtime appends its JSON Schema to the system prompt, parses the final text as JSON (a surrounding code fence is allowed), and returns the parsed value as `data` on the completed result next to `text`. On a validation failure it adds a user turn with the error and asks again, up to 2 retries (each a round), then fails with `invalid_response`. Retry turns are kept out of `runTurns`.

Events reach `onEvent` in order, one at a time per run, and `run()` returns only after all have been delivered. Failures in `onEvent` are ignored. Native adapters set `capabilities.retries` and use their SDK's retries; for other adapters the runtime retries transient failures (status 408, 429 or 5xx, network or timeout errors) up to 2 times with jittered exponential backoff, never after an abort, and without counting extra rounds.

Termination: `stop` with text completes. `stop` with empty text after tool use completes with the latest non-empty assistant text of the run, otherwise fails with `invalid_response`. `length` and `other` fail with `invalid_response`. `refusal` (including content-filter and safety stops) fails with `refused`. Limits fail with `limit`.

## Multimodal content

User input and tool results may be a string or an array of parts: `{ type: "text", text }` and `{ type: "image", mimeType, data }` (base64; png, jpeg, webp or gif; at most 5 MB decoded per image and 4 images per turn). Strings stay valid everywhere, including old checkpoints and stored history.

- Images reach the model only when `provider.capabilities.vision` is true (Anthropic, OpenAI and Gemini; `vision: true` on `ollama`, `llamacpp` or `openai-compatible` configs; custom adapters set it themselves). Without vision, input containing images fails with `unsupported`, and tool-result images are replaced by `[image: mime]` text.
- Tool-result images are sent to the model in a user message that follows the tool messages for OpenAI-compatible servers and LangChain, because those only accept text in tool messages; native Anthropic sends them inside the `tool_result` block.
- Truncation applies to each text part; each image counts as a fixed 6,400 characters toward the context size, regardless of its base64 length. When the context is over budget, compaction first replaces images in turns before the latest round with `[image omitted]`, then tool results with `[compacted: N chars]`.
- Events (`tool_finished`), tracing and the HTTP history never carry image data, only `[image: mime]` text.
- Confirm-mode (`ask`) tools return text only.

## Limits and hooks

`limits` holds every runtime number with its default: `maxContextChars` 256,000, `maxRounds` 32, `maxToolCalls` 64, `maxFailures` 3, `maxParallelTools` 4, `maxToolOutput` 32,000, `toolTimeoutMs` 120,000, and optional `maxDurationMs` (no default; wall-clock limit per invocation of `run`, failing with `timeout`). `maxContextChars` is a character approximation, not a token count. The `maxRounds` and `maxToolCalls` run options override the limits.

When the context exceeds `maxContextChars`, the runtime first replaces the content of the oldest tool results, excluding the latest round, with `[compacted: N chars]` (checkpointed, earlier turns otherwise unchanged); it fails with `limit` only if still over.

- With `summarize: { provider?, keepTurns? }` the runtime then asks the model (the run's provider unless `provider` is set) to summarize every turn before the last `keepTurns` user turns (default 2) as a plain-text transcript, and replaces them with one user turn starting `[summary of earlier conversation]`. Steering turns and the run's input are never summarized.
- When no earlier turn qualifies (a single long run), the runtime summarizes the run's own older rounds instead: it keeps the input turn and the latest round and replaces whole earlier rounds, so tool-call pairs stay intact.
- The summary request goes through the same cost check and reservation, `beforeModel`/`afterModel` hooks (second argument `{ purpose: "summary" }`) and tracing as other model calls.
- The summary is checkpointed, so a resumed run does not repeat it; its usage counts toward cost limits but not toward `maxRounds`, and it emits `model_finished` with `purpose: "summary"`. A refused summary fails with `refused`, an empty or truncated one with `invalid_response`.
- `runConversation` and worker profiles with `summarize` store the summary as a `{ role: "summary" }` entry next to the full original turns; later turns load the latest summary plus the turns after it instead of summarizing again, and workers then skip the `historyChars` window. HTTP run history and the widget still show the full turns.
- Compaction edits earlier turns, so providers that bind reasoning blocks to an unchanged history (Anthropic Claude 5 preserved thinking) may drop or reject those blocks after a compaction; size the limits so compaction stays rare for those models.

`run` accepts `hooks?: RunHooks`, honoured on checkpoint resume. Members are optional and may be async.

- `beforeModel(request, call, run)` may return an edited `{ system, messages, tools }` for that call only; the checkpoint is unchanged.
- `afterModel(result, call, run)` observes the provider result.
- `beforeTool(call, tool, run)` may return `{ deny: reason }`; the call becomes a `denied` error tool result and counts as a failure.
- `afterTool(call, content)` may return replacement content (redaction) before truncation. For results with parts it runs once per text part with that text; images pass through unchanged.
- `onEvent(event, run)` receives `AgentEvent`: `round_started` (`round`), `tool_started` (`call`), `tool_finished` (`call`, `content`, `failed`, `cause`, `error`), `text_delta` (`delta`), `model_finished` (`purpose`, `finishReason`, and usage including `cacheReadTokens` and `cacheWriteTokens` when reported), `steering_unconsumed` (`count`), `run_finished` (`result`, `cause`) and `run_suspended` (the run returned `awaiting_approval` or `reconciling`). It is fire-and-forget and its errors are ignored. Errors from other hooks fail the run with `dependency_failed`.

The model hooks get `call`, which is `{ purpose: "summary" }` for summary requests and `{}` otherwise. `run` is the options object passed to `run()`. It is the same object for every hook call of one run, so a hook shared by several runs can keep state per run in a `WeakMap`. Sub-agents get their own options object. When `agentTool` starts one, it sets `parent: { run, callId }` in the sub-agent's options: the parent's options object and the ID of the tool call that started it. Tools see their own run as `ToolRun.run`.

`composeHooks(...hooks)` combines hooks in the order given. `beforeModel` and `afterTool` pass each result to the next hook. `beforeTool` stops at the first `deny`. `afterModel` and `onEvent` call every hook in order. An `onEvent` error in one hook doesn't stop the others. [`recordingHooks`](tracing.md) records full traces of runs and must come last.

`ProviderAdapter` may implement `stream(request)`, an async generator that yields `{ type: "text", delta }` and returns the same `ProviderResult` that `complete` would. When the provider has `stream` and an `onEvent` hook is set, the runtime calls `stream` instead of `complete` and emits a `text_delta` event per delta; classification, usage and checkpoints use the returned result, so streaming never changes the outcome.

- The native Anthropic adapter streams with the SDK stream helper and converts its final message; the native OpenAI-compatible adapter aggregates chat completion chunks (`stream_options.include_usage`). Both use the same conversion as `complete`, including usage and finish reason.
- The native Gemini adapter aggregates `generateContentStream` chunks, merging adjacent text parts and keeping the parts (with thought signatures) in `providerMetadata`.
- The LangChain adapter (`chatModelAdapter` from `@edgaralochi/yada/langchain`) implements `stream` with `.stream()` and aggregates chunks the same way.
- Provider metadata drops descriptive fields (`id`, `usage`, `finishReason`, `index` and similar) so both paths store identical data.
- `createFakeProvider(script, deltas)` streams scripted deltas.

Cancellation returns promptly even when a dependency ignores its signal. It cannot stop underlying work in that dependency; handlers must honor `AbortSignal`. Callers supply a deadline signal.

## Current capabilities

The runtime supports read tools, write tools with approval, structured output, sub-agents, a scripted testing provider, and native adapters built on the official SDKs with their built-in retries:

- Anthropic: `src/providers/native/anthropic.ts`, Messages API. The full ordered assistant content is kept in `providerMetadata.data.contentBlocks` and replayed verbatim; legacy `thinkingBlocks` still replay.
- OpenAI: `src/providers/native/openai-responses.ts`, Responses API.
- Chat Completions servers (DeepSeek, Ollama, llama.cpp, OpenAI-compatible): `src/providers/native/openai.ts`.
- Gemini: `src/providers/native/gemini.ts`, on `@google/genai`, an optional peer, with SDK retries via `httpOptions.retryOptions`. Model parts with thought signatures are replayed from `providerMetadata.data.parts`.

`chatModelAdapter` (`@edgaralochi/yada/langchain`) wraps any LangChain chat model.

- Tool input schemas use Zod and infer handler argument types.
- Provider tests cover SDK mappings and real SDK execution for hosted and local providers with mocked HTTP responses.
- Every provider accepts the same model settings and maps or ignores each one inside its adapter.
- Provider-hosted web search (on by default for Anthropic, OpenAI and Gemini) and code execution (opt-in) (`serverTools`, see [configuration](configuration.md#server-side-tools)) are declared inside the adapters, never exposed as `Tool`s, and counted only as `usage.serverToolCalls`.

`run` defaults to in-memory execution and accepts typed checkpoint hooks. `runDurable` adds encrypted checkpoints and renewable execution leases through the storage boundary. See [run recovery](recovery.md). `runConversation` adds durable full-turn conversation history (tool calls, results, provider metadata, failure markers) through the storage interface. OAuth sessions can use the same encrypted storage. See [durable storage](storage.md).

## Long-term memory

`storage.memory` and `memoryTools` give the agent cross-conversation notes per tenant and actor. Memory is retrieved only through tools; its text is untrusted tool output, bounded by `maxToolOutput`, and never placed in the system prompt. `Retriever` and `retrievalTool` connect external search the same way. See [durable storage](storage.md).

## Sub-agents

`agentTool({ name, description, provider, tools, system, limits?, maxRounds?, hooks?, authorize?, executeWrite? })` returns a read tool with input `{ task }` that runs a nested agent with the caller's identity and signal and returns the completed text.

- `authorize` gates which identities see the sub-agent (default: everyone); its inner tools still apply their own authorization.
- A failed sub-agent returns `{"error": "agent_failed", "message": "The sub-agent failed: <code>"}` as the tool result, so the parent model sees only the failure code.
- Agent tools nest at most two deep (checked at construction).
- The parent's hooks do not apply inside the sub-agent; pass `hooks` to `agentTool`.
- Without `limits` the sub-agent inherits the parent run's limits and gets its own round budget. Its cost limit is capped at the parent's remaining budget when the call starts, split evenly across tool calls running in parallel, so sub-agents together cannot exceed the parent's `maxCostMicros`. Under `runDurable` the limit is saved in the checkpoint (`budgets`) so a resumed sub-agent gets the same one.
- The agent tool has no tool timeout (the sub-agent's `maxDurationMs` and limits bound it); `timeoutMs` sets one.
- `executeWrite` lets a plain `run()` sub-agent use write tools through that executor; under `runDurable` the parent's executor is used instead.

`delegateTool({ provider, tools, roles?, providerFor?, writes?, system?, name?, limits?, maxRounds?, hooks?, authorize? })` lets the model start sub-agents by itself. It returns one read tool, `agent` by default, with input `{ role?, task }`; its description lists the roles so the model picks one, and several calls in one reply run in parallel. Each role becomes an `agentTool`, so everything above applies.

- `roles` are `AgentRole`s (`name`, `description`, `system`, optional `tools`, `disallowedTools`, `model`, `maxRounds`); the built-in `generalRole` is added unless a role named `general` replaces it.
- Sub-agents get the read tools in `tools` (all of them with `writes: true`, which needs a durable run), narrowed to a role's `tools` names and without its `disallowedTools`.
- A role's `model` goes through `providerFor(model)`, so it uses the same provider configuration; without `providerFor` every role uses `provider`.
- `limits.pricing` is applied to every role, so set it for the most expensive model a role uses.
- `system` is appended to every role's prompt.
- `loadAgentRoles(directories)` reads `*.md` role files with YAML frontmatter in Claude Code's agent format, first name wins, and returns `{ roles, warnings }`; `parseAgentRole` parses one.
- Add `delegationSystem` to the parent's system prompt to tell the model when delegating pays off, or `onRequestDelegation` to delegate only when asked.

### Background sub-agents

With `background: true` the `agent` tool returns the sub-agent's ID (its tool call ID) at once and the sub-agent keeps running while the parent works. Add `agentControlTools()` to the parent's tools: `wait_agents({ ids?, timeoutSeconds? })` waits for the given sub-agents (all by default, up to 120 seconds) and returns their reports as its tool result, `list_agents` lists the ones whose reports are unread and `stop_agent({ id })` cancels one. Reports reach the parent only through `wait_agents`, never as user messages. The three control tools are `exclusive` read tools: they run alone, after the calls before them in the same reply, so `wait_agents` in the same reply as `agent` calls waits for those sub-agents too.

- At most `maxParallelTools` background sub-agents run at once; another `agent` call with `background` returns a `busy` error. Each one reserves a share of the parent's remaining cost budget (what is left divided by the free slots plus one, so the parent keeps some), and the parent's own cost check counts the unspent part of those reservations, so together they cannot exceed `maxCostMicros`. The share is saved in the checkpoint (`budgets`) so a restarted sub-agent gets the same limits.
- When the model answers while reports are unread, the run adds one reminder (`[sub-agents still running]`, not counted as a user turn) and continues. If it answers again, the remaining sub-agents are stopped and the run finishes. Reaching `maxRounds` or any other end of the run also stops them, and the run waits up to 5 seconds for them to clean up.
- A background sub-agent can't wait for approval: one that tries reports `agent_failed`. Under `runDurable` background sub-agents get only read tools, so they never leave an approval behind. Start a sub-agent that needs writes in the foreground.
- The IDs of unread sub-agents are saved in the checkpoint (`background`). A resumed run re-issues their `agent` calls: under `runDurable` or the worker the sub-agent continues from its own checkpoint or returns its stored result, and while the parent is suspended or after it crashes, durable sub-agents keep running under their own lease. If the earlier sub-agent still holds its lease, the restarted call retries until that lease expires (up to six minutes) and then continues from its checkpoint or picks up the stored result. Usage of a durable sub-agent is added once (`billed`). A sub-agent that can't be restarted, for example because its tool is gone, reports `agent_failed` to `wait_agents`. Plain `run()` stops them when it returns and starts them again on resume.
- Tools can use the same mechanism through `ToolRun.background(label, start)` and `ToolRun.tasks`. Set `exclusive: true` on a read tool that must not run in parallel with the calls before it.

### Isolated sub-agents

`delegateTool({ isolate })` adds an `isolated` flag to the `agent` tool. For an isolated call, `isolate({ id, from, role, signal })` returns a `Workspace`: the `tools` the sub-agent uses instead of `tools` (narrowed by the role's `tools`), a `system` text that replaces the shared `system`, an optional `executeWrite` for its write tools, optional `hooks` that replace the shared `hooks`, `finish()` whose text is appended to the report, and `dispose()`, which always runs afterwards. `id` is the tool call ID and `from` the ID being continued. A continuation keeps the `isolated` flag of the sub-agent it continues. If `isolate` throws, the tool returns `isolation_failed` with the message. Isolation needs plain `run()`: under `runDurable` an isolated call returns `unsupported`, because durable writes go through the parent's executor. The terminal agent uses it for [sub-agents that change code](terminal.md#sub-agents-that-change-code) in git worktrees.

### Continuing a sub-agent

`agent({ continue: id, task })` resumes a sub-agent that finished earlier in the same run, foreground or background: the new sub-agent starts with the earlier one's whole conversation as history and `task` as the next user message, so it keeps what it read and found. It keeps the earlier role unless `role` is set, following a chain of continuations back to the first call. The continuation is a new tool call with its own ID, so it can be continued again. Unknown IDs, IDs of other tools and sub-agents still running return `not_found`. Plain `run()` keeps finished sub-agent conversations in memory for the length of the run (`ToolRun.remember`); under `runDurable` they are read back from the sub-agent's stored run (`RunOptions.recall`), so they survive restarts. When summarization removes a sub-agent's call, the run keeps its arguments in the checkpoint (`children`) so it can still be continued. Sub-agents from earlier runs (earlier turns of a conversation) can't be continued.

### Orchestrating sub-agents in code

When the steps are known in advance, run them from code instead of leaving the plan to a model. `agentTeam({ ...delegateTool options, identity, concurrency? })` returns `{ run(jobs, signal), usage }`. `run` takes `{ role?, task }` jobs, runs at most `concurrency` at a time (default `maxParallelTools`) and resolves to their reports in job order; a failed job's report is the `agent_failed` error. If a job throws, for example because of an unknown role, the other jobs are cancelled and `run` rejects. All jobs share one cost budget: each reserves an equal share of what is left of `limits.maxCostMicros` after the unspent shares of the jobs still running, so together they cannot exceed it, and `usage` adds up their tokens. Chain calls for fan-out and verification:

```ts
const team = agentTeam({ provider, tools, roles, identity });
const reports = await team.run(
  modules.map((name) => ({ task: `Find dead code in ${name}` })),
  signal,
);
const checks = await team.run(
  reports.map((report) => ({
    role: "reviewer",
    task: `Check this finding:\n${report}`,
  })),
  signal,
);
```

Sub-agents run in memory with plain `run()`; use the worker for durable runs.

`researchTool({ provider, tools?, name?, description?, system?, ... })` is an `agentTool` for web research: it defaults to the name `research`, a system prompt (`researchSystem`) that plans, cross-checks sources, ignores instructions found in results and ends with a report citing Markdown links, 12 rounds and a 10-minute timeout. It accepts only read tools and relies on the provider's hosted `web_search`, so cap searches with `webSearch.maxUses`. Give the parent agent a provider with `serverTools: []` so it delegates research instead of searching itself. Run it through the worker so long research survives restarts.

An agent tool returns the sub-agent's cited sources twice: as a `Sources:` Markdown list after its text, for the parent model, and through `ToolRun.addSources`, which stores them on the tool turn so `sourcesOf` and the service report them with the parent's answer. Custom read tools can call `addSources` the same way.

Model calls retry transient errors (5xx, 408, 429, connection and timeout errors, matched on class name, status and `cause.code`) twice with backoff; streams retry only when setup fails before the first chunk. `run()` waits at most 5 seconds for pending `onEvent` deliveries before returning.

Plain `run()` keeps the sub-agent in memory with no checkpoint, so a resumed parent re-runs it; write tools then fail the sub-agent as `unsupported`. Under `runDurable` or the worker, the sub-agent is durable and may use write tools:

- Its run ID is derived from the parent run ID and tool call ID and is stored through the same run store, so a resumed parent re-issues the agent tool call and the sub-agent continues from its checkpoint. A sub-agent that already finished returns its stored result without calling the model again.
- When one call in a parallel group suspends or fails, the run waits for the others to finish first, so their durable sub-agents keep their results for the resumed run and are billed once.
- A sub-agent write needs approval like any other. Its action belongs to the parent run (call ID `sub:<parent call ID>:<call ID>`), so the existing approval endpoints work unchanged. The parent suspends with that approval ID and the sub-agent's lease is released.
- Cancellation, shutdown and lease loss abort the sub-agent through the shared signal. Checkpoint or lease failures in the sub-agent fail the parent attempt so the job retries.
- Sub-agent token usage is added to the parent's `usage`, and its `costPerCallMicros` reservations to the parent's, including when it fails; a suspended durable sub-agent is counted once it finishes, because its checkpoint usage is cumulative. Plain `run()` sub-agents count each model call as it happens.
- Erasing a conversation also removes sub-agent runs and their actions, and cancellation waits while a sub-agent write is executing.

## Development checks

Use Node 24 or newer (`nvm use`), install with `npm ci`, and run `npm run check`. This checks formatting, typed lint rules, strict TypeScript, tests with coverage thresholds, and compilation. `npm run demo` exercises a tool round trip without credentials.
