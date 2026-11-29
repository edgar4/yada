import type { RunEvent } from "../client/index.js";

export const defaultLabels = {
  title: "{name}",
  empty: "Send a message to start the conversation.",
  conversation: "Conversation",
  message: "Message",
  placeholder: "Message {name}",
  send: "Send",
  cancel: "Cancel run",
  reconnect: "Reconnect",
  you: "You: ",
  ready: "Ready",
  loading: "Loading conversation",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  disconnected: "Disconnected",
  toolRunning: "Running {tool}",
  toolFinished: "Finished {tool}",
  tool: "tool",
  progress: "working",
  reconciling: "reconciling",
  steeringReceived: "message received",
  queued: "queued",
  running: "running",
  awaitingApproval: "awaiting approval",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  cancelRequested: "Cancellation requested",
  approved: "Action approved",
  declined: "Action declined",
  approvalGroup: "Action approval",
  approvalTitle: "Review action before approving",
  approvalScreen: "Screen before the action, with its target marked",
  approve: "Approve action",
  decline: "Decline action",
  remember: "Remember this approval for this run",
  loadFailed: "Could not load the saved run.",
  connectionFailed: "Connection failed. Reconnect to resume this run.",
  cancelFailed: "Cancellation failed. Try again.",
  decisionFailed:
    "Approval decision failed. Reconnect to review its current status.",
  steerFailed: "Could not send your message. Try again.",
  messageInvalid: "Could not send this message. It may be too long.",
  sources: "Sources",
  errorFailed: "The run failed.",
  errorCancelled: "The run was cancelled.",
  errorLimit: "The run stopped after reaching its usage limit.",
  errorDependencyFailed: "A service the assistant depends on failed.",
  errorRefused: "The assistant declined to answer this request.",
  errorTimeout: "The run took too long and was stopped.",
  errorRetryExhausted: "The run failed after several attempts.",
  errorCorruptRecord:
    "This run's saved data was damaged, so it was stopped. Send a new message to continue.",
};
const namedLabels: Partial<typeof defaultLabels> = {
  title: "{name}",
  empty: "Send {name} a message to start the conversation.",
  conversation: "Conversation with {name}",
  message: "Message {name}",
  placeholder: "Message {name}",
  errorDependencyFailed: "A service {name} depends on failed.",
  errorRefused: "{name} declined to answer this request.",
};
export type WidgetLabels = Readonly<Record<keyof typeof defaultLabels, string>>;
export const errorLabels: Record<string, keyof WidgetLabels> = {
  limit: "errorLimit",
  dependency_failed: "errorDependencyFailed",
  refused: "errorRefused",
  timeout: "errorTimeout",
  retry_exhausted: "errorRetryExhausted",
  corrupt_record: "errorCorruptRecord",
  cancelled: "errorCancelled",
};
export const statusLabels: Partial<
  Record<RunEvent["type"], keyof WidgetLabels>
> = {
  queued: "queued",
  running: "running",
  awaiting_approval: "awaitingApproval",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  progress: "progress",
  reconciling: "reconciling",
  steering_received: "steeringReceived",
};
const isLabelKey = (key: string): key is keyof WidgetLabels =>
  key in defaultLabels;
const labelKeys = Object.keys(defaultLabels).filter(isLabelKey);
export function resolveLabels(
  name: string | null | undefined,
  overrides?: Partial<WidgetLabels>,
): WidgetLabels {
  const shown = name || "Yada";
  const labels: Record<keyof WidgetLabels, string> = { ...defaultLabels };
  for (const key of labelKeys)
    labels[key] = (
      overrides?.[key] ??
      (name ? namedLabels[key] : undefined) ??
      defaultLabels[key]
    ).replaceAll("{name}", () => shown);
  return labels;
}
