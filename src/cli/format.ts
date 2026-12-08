import type { PermissionMode } from "../coding/agent.js";
import type { ToolCall } from "../core/contracts.js";

export const modes: readonly PermissionMode[] = [
  "ask",
  "auto-edit",
  "auto",
  "read-only",
  "plan",
];

export const planModes = { "1": "ask", "2": "auto-edit", "3": "auto" } as const;
export const planQuestion =
  "Run this plan? 1 ask before each change · 2 auto-edit · 3 auto · or type what to change";

export const isMode = (value: unknown): value is PermissionMode =>
  modes.some((mode) => mode === value);

export const printable = (text: string) =>
  text.replace(
    /(?![\n\t])[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );

export const help = `Commands:
  /clear            start a new session
  /undo             revert the file edits from the latest turn that made any
  /resume [n]       list sessions for this project, or resume number n
  /mode <mode>      ${modes.join(", ")}
  /model <name>     switch model
  /agents           list the sub-agent roles
  /computer [kind]  browser, docker or off: let the agent use a screen
  /exit             quit
Ctrl+C stops the current turn; press it again on an empty prompt to quit.
While the agent works, Enter sends it more direction.
At an approval, d saves it to .yada/settings.json so it is not asked again,
and t (or typed text with --plain) declines and tells the agent what to do
instead; approval keys count after a pause, with nothing typed.`;

export function callSummary(call: ToolCall) {
  const args = (call.args ?? {}) as Record<string, unknown>;
  const main = ["command", "path", "pattern", "name"]
    .map((key) => args[key])
    .find((value) => typeof value === "string");
  const text = typeof main === "string" ? main : JSON.stringify(args);
  return `${call.name}(${printable(text.length > 80 ? `${text.slice(0, 79)}…` : text)})`;
}

export function resultSummary(content: string, failed: boolean) {
  if (failed || content.startsWith('{"error"'))
    return (/"message":"([^"]*)"/.exec(content)?.[1] ?? content).slice(0, 200);
  const lines = content.trimEnd().split("\n");
  return lines.length > 1
    ? `${String(lines.length)} lines`
    : (lines[0] ?? "").slice(0, 120);
}

export function failureText(code: string, cause?: string) {
  if (code === "cancelled") return "Stopped.";
  const detail =
    cause &&
    ([...cause.matchAll(/\\*"message\\*":\s*\\*"([^"\\]+)/g)].at(-1)?.[1] ??
      cause);
  return `The run failed: ${code}${detail ? ` (${detail})` : ""}.`;
}
