import { isDeepStrictEqual } from "node:util";
import type { Turn } from "../core/contracts.js";
import { contentText } from "../core/content.js";
import { usageCostMicros, type RunLimits } from "../core/limits.js";
import type { ResolvedStep, Trace } from "../trace/format.js";
import { printable } from "./format.js";

export type Pricing = NonNullable<RunLimits["pricing"]>;
export type Line = Readonly<{
  text: string;
  tone?: "dim" | "red" | "green" | "bold";
}>;
export type Row = Readonly<{ key: string; lines: Line[]; open?: boolean }>;
type Model = Extract<ResolvedStep, { type: "model" }>;
type Tool = Extract<ResolvedStep, { type: "tool" }>;
type Round = {
  key: string;
  runPath: readonly string[];
  round: number;
  models: Model[];
  tools: Tool[];
  context: Line[];
};

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const short = (text: string, max = 100) => {
  const line = printable(text.replace(/\s+/g, " ").trim());
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
const turnText = (turn: Turn) =>
  turn.role === "assistant"
    ? [
        turn.content && short(turn.content),
        turn.toolCalls.length &&
          `calls ${turn.toolCalls.map((call) => call.name).join(", ")}`,
      ]
        .filter(Boolean)
        .join(" · ")
    : `${turn.role === "tool" ? `${turn.name} → ` : ""}${short(contentText(turn.content))}`;
const tokens = (models: readonly Model[]) =>
  models.reduce(
    (sum, model) => ({
      input: sum.input + (model.result?.usage?.inputTokens ?? 0),
      output: sum.output + (model.result?.usage?.outputTokens ?? 0),
    }),
    { input: 0, output: 0 },
  );
const cost = (models: readonly Model[], pricing: Pricing) =>
  models.reduce(
    (sum, model) =>
      sum +
      (model.result?.usage ? usageCostMicros(pricing, model.result.usage) : 0),
    0,
  );
const usageText = (models: readonly Model[], pricing?: Pricing) => {
  const { input, output } = tokens(models);
  return `${String(input)} in · ${String(output)} out tokens${pricing ? ` · $${(cost(models, pricing) / 1e6).toFixed(4)}` : ""}`;
};
const seconds = (ms: number) =>
  ms < 1000 ? `${String(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;

function contextLines(previous: Model | undefined, model: Model): Line[] {
  const before = previous ? (plain(previous.request.messages) as Turn[]) : [];
  const after = plain(model.request.messages) as Turn[];
  let same = 0;
  while (
    same < before.length &&
    same < after.length &&
    isDeepStrictEqual(before[same], after[same])
  )
    same++;
  return [
    ...(previous && previous.request.system !== model.request.system
      ? [{ text: "system prompt changed", tone: "bold" as const }]
      : []),
    ...(previous &&
    !isDeepStrictEqual(
      plain(previous.request.tools),
      plain(model.request.tools),
    )
      ? [{ text: "tools changed", tone: "bold" as const }]
      : []),
    ...(before.length > same
      ? [
          {
            text: `- ${String(before.length - same)} turns removed`,
            tone: "red" as const,
          },
        ]
      : []),
    ...after.slice(same).map((turn) => ({
      text: `+ ${turn.role}: ${turnText(turn)}`,
      tone: "green" as const,
    })),
  ];
}

const cache = new WeakMap<Trace, Round[]>();
function rounds(trace: Trace): Round[] {
  const cached = cache.get(trace);
  if (cached) return cached;
  const current = new Map<string, Round>();
  const last = new Map<string, Model>();
  const list: Round[] = [];
  for (const step of trace.steps) {
    const path = step.runPath.join("/");
    if (step.type === "round") {
      const round: Round = {
        key: `${path}#${String(step.round)}`,
        runPath: step.runPath,
        round: step.round,
        models: [],
        tools: [],
        context: [],
      };
      current.set(path, round);
      list.push(round);
    }
    const round = current.get(path);
    if (!round) continue;
    if (step.type === "tool") round.tools.push(step);
    if (step.type !== "model") continue;
    round.models.push(step);
    if (step.purpose) continue;
    round.context.push(...contextLines(last.get(path), step));
    last.set(path, step);
  }
  cache.set(trace, list);
  return list;
}
const clean = (lines: Line[]) =>
  lines.map((line) => ({
    ...line,
    text: printable(line.text).replaceAll("\t", "  "),
  }));

export function traceRows(
  trace: Trace,
  open: ReadonlySet<string> | "all",
  pricing?: Pricing,
): Row[] {
  const isOpen = (key: string) => open === "all" || open.has(key);
  const rows = rounds(trace).flatMap((round): Row[] => {
    const where = round.runPath.length
      ? `  sub-agent ${round.runPath.join(" › ")}`
      : "";
    const duration = [...round.models, ...round.tools].reduce(
      (sum, step) => sum + step.durationMs,
      0,
    );
    const failed = round.models.some((model) => !model.result);
    const header: Row = {
      key: round.key,
      open: isOpen(round.key),
      lines: [
        {
          text: `${"  ".repeat(round.runPath.length)}Round ${String(round.round)}${where}  ${usageText(round.models, pricing)}  ${String(round.tools.length)} tool call${round.tools.length === 1 ? "" : "s"}  ${seconds(duration)}${failed ? "  model call failed" : ""}`,
          tone: failed ? "red" : "bold",
        },
      ],
    };
    if (!header.open) return [header];
    const indent = "  ".repeat(round.runPath.length + 1);
    return [
      {
        ...header,
        lines: [
          ...header.lines,
          ...round.models
            .filter((model) => model.purpose)
            .map((model) => ({
              text: `${indent}${model.purpose ?? ""} call  ${usageText([model], pricing)}`,
              tone: "dim" as const,
            })),
          ...(round.context.length
            ? [
                { text: `${indent}Context`, tone: "dim" as const },
                ...round.context.map((line) => ({
                  ...line,
                  text: `${indent}  ${line.text}`,
                })),
              ]
            : []),
          ...round.models
            .filter((model) => !model.purpose && model.result)
            .map((model) => ({
              text: `${indent}Reply  ${model.result ? turnText({ role: "assistant", ...model.result }) : ""}`,
            })),
        ],
      },
      ...round.tools.map((tool): Row => {
        const key = `${round.key}/${String(tool.seq)}`;
        const head: Line = {
          text: `${indent}${tool.failed ? "✗" : "✓"} ${tool.call.name} ${short(JSON.stringify(tool.call.args ?? null), 80)}  ${seconds(tool.durationMs)}`,
          ...(tool.failed ? { tone: "red" as const } : {}),
        };
        if (!isOpen(key)) return { key, open: false, lines: [head] };
        return {
          key,
          open: true,
          lines: [
            head,
            ...printable(JSON.stringify(tool.call.args ?? null, null, 2))
              .split("\n")
              .map((text) => ({
                text: `${indent}    ${text}`,
                tone: "dim" as const,
              })),
            ...(tool.error
              ? [
                  {
                    text: `${indent}    error ${tool.error.code}${tool.cause ? `: ${tool.cause}` : ""}`,
                    tone: "red" as const,
                  },
                ]
              : []),
            ...printable(tool.content)
              .split("\n")
              .map((text) => ({ text: `${indent}    ${text}` })),
          ],
        };
      }),
    ];
  });
  return rows.map((row) => ({ ...row, lines: clean(row.lines) }));
}

export function traceSummary(trace: Trace, pricing?: Pricing): Line[] {
  const { header, steps } = trace;
  const root = steps.filter((step) => !step.runPath.length);
  const end = [...root]
    .reverse()
    .find((step) => step.type === "finished" || step.type === "suspended");
  const result =
    end?.type === "finished" || end?.type === "suspended"
      ? end.result
      : undefined;
  const models = steps.flatMap((step) => (step.type === "model" ? [step] : []));
  return clean([
    {
      text: `Trace ${header.traceId}  ${header.provider}${header.model ? ` ${header.model}` : ""}  ${new Date(header.startedAt).toISOString()}`,
      tone: "bold",
    },
    {
      text: `${String(root.filter((step) => step.type === "round").length)} rounds  ${usageText(models, pricing)}  ${
        result
          ? result.status === "failed"
            ? `failed: ${result.code}`
            : result.status
          : "unfinished"
      }`,
      tone: "dim",
    },
  ]);
}
