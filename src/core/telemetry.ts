import type { RunHooks } from "./hooks.js";
type Attribute = string | number | boolean;
export interface Span {
  setAttribute(key: string, value: Attribute): void;
  setStatus(status: { code: "ok" | "error" }): void;
  end(): void;
}
export interface Tracer {
  startSpan(
    name: string,
    attributes?: Record<string, Attribute>,
    parent?: Span,
  ): Span;
}
const errorCodes = new Set([
  "unknown_tool",
  "denied",
  "invalid_arguments",
  "tool_failed",
  "timeout",
]);
const category = (content: string) => {
  try {
    const { error } = JSON.parse(content) as { error?: unknown };
    return typeof error === "string" && errorCodes.has(error) ? error : "error";
  } catch {
    return "error";
  }
};
type RunSpans = { run?: Span; model?: Span; tools: Map<string, Span> };

export function tracingHooks(
  tracer: Tracer,
  info: { provider?: string; model?: string } = {},
): RunHooks {
  const runs = new WeakMap<object, RunSpans>();
  const anonymous = {};
  const spans = (key: object = anonymous) => {
    let found = runs.get(key);
    if (!found) runs.set(key, (found = { tools: new Map() }));
    return found;
  };
  const root = (state: RunSpans) =>
    (state.run ??= tracer.startSpan("yada.run"));
  const tool = (state: RunSpans, id: string, name: string) => {
    let span = state.tools.get(id);
    if (!span) {
      span = tracer.startSpan("yada.tool", { "tool.name": name }, root(state));
      state.tools.set(id, span);
    }
    return span;
  };
  const close = (span: Span, ok: boolean) => {
    span.setStatus({ code: ok ? "ok" : "error" });
    span.end();
  };
  return {
    beforeModel(_request, call, run) {
      const state = spans(run);
      state.model = tracer.startSpan(
        "yada.model",
        {
          ...(call?.purpose ? { "model.purpose": call.purpose } : {}),
          ...(info.provider ? { "model.provider": info.provider } : {}),
          ...(info.model ? { "model.name": info.model } : {}),
        },
        root(state),
      );
      return undefined;
    },
    afterModel(result, _call, run) {
      const state = spans(run);
      const { model } = state;
      if (!model) return undefined;
      model.setAttribute("model.finish_reason", result.finishReason);
      if (result.usage) {
        model.setAttribute("usage.input_tokens", result.usage.inputTokens);
        model.setAttribute("usage.output_tokens", result.usage.outputTokens);
        if (result.usage.cacheReadTokens !== undefined)
          model.setAttribute(
            "usage.cache_read_tokens",
            result.usage.cacheReadTokens,
          );
        if (result.usage.cacheWriteTokens !== undefined)
          model.setAttribute(
            "usage.cache_write_tokens",
            result.usage.cacheWriteTokens,
          );
        if (result.usage.serverToolCalls !== undefined)
          model.setAttribute(
            "usage.server_tool_calls",
            result.usage.serverToolCalls,
          );
      }
      close(model, true);
      delete state.model;
      return undefined;
    },
    beforeTool(call, definition, run) {
      tool(spans(run), call.id, call.name).setAttribute(
        "tool.effect",
        definition.effect,
      );
      return undefined;
    },
    onEvent(event, run) {
      const state = spans(run);
      if (event.type === "tool_started")
        tool(state, event.call.id, event.call.name);
      else if (event.type === "tool_finished") {
        const span = tool(state, event.call.id, event.call.name);
        span.setAttribute(
          "tool.outcome",
          event.failed ? category(event.content) : "ok",
        );
        if (event.cause) span.setAttribute("tool.cause", event.cause);
        close(span, !event.failed);
        state.tools.delete(event.call.id);
      } else if (
        event.type === "run_finished" ||
        event.type === "run_suspended"
      ) {
        const ok = event.type === "run_suspended";
        if (state.model) close(state.model, ok);
        for (const span of state.tools.values()) close(span, ok);
        delete state.model;
        state.tools.clear();
        const span = root(state);
        span.setAttribute("run.status", event.result.status);
        if (event.result.status === "failed")
          span.setAttribute("run.code", event.result.code);
        if (event.type === "run_finished" && event.cause)
          span.setAttribute("run.cause", event.cause);
        close(span, ok || event.result.status === "completed");
        delete state.run;
      }
      return undefined;
    },
  };
}
