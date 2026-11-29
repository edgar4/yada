import type { BrowserClient, Approval } from "../client/index.js";
import type { Source } from "../core/content.js";
import type { WidgetLabels } from "./labels.js";

export type WidgetMessage = Readonly<{
  role: "user" | "assistant";
  text: string;
  streaming: boolean;
  sources: readonly Source[];
}>;
export type WidgetRenderHelpers = Readonly<{
  markdown: (text: string) => DocumentFragment;
  text: (text: string) => Text;
  sources: (sources: readonly Source[]) => Node;
}>;
export type WidgetApprovalActions = Readonly<{
  approve: (options?: Readonly<{ remember?: boolean }>) => void;
  decline: () => void;
  disabled: boolean;
  canRemember: boolean;
}>;
export type WidgetActivity = Readonly<{
  tool: string;
  phase: "started" | "finished";
  failed: boolean;
}>;
export type WidgetRendered = Node | string | null | undefined;
export type WidgetSuggestion =
  string | Readonly<{ label: string; text: string }>;
export type WidgetAvatar =
  Readonly<{ image: string }> | Readonly<{ text: string }> | false;
export type WidgetComposerOptions = Readonly<{
  autoGrow?: boolean;
  send?: "text" | "icon";
  enter?: "send" | "newline";
}>;
export type WidgetOptions = Readonly<{
  client: BrowserClient;
  conversationId: string;
  profileId: string;
  labels?: Partial<WidgetLabels>;
  name?: string;
  subtitle?: string;
  avatar?: WidgetAvatar;
  header?: boolean;
  fill?: boolean;
  colorScheme?: "light" | "dark" | "auto";
  styles?: string | CSSStyleSheet;
  unstyled?: boolean;
  composer?: WidgetComposerOptions;
  suggestions?: readonly WidgetSuggestion[];
  renderMessage?: (
    message: WidgetMessage,
    helpers: WidgetRenderHelpers,
  ) => WidgetRendered;
  renderApproval?: (
    approval: Approval,
    actions: WidgetApprovalActions,
    helpers: WidgetRenderHelpers,
  ) => WidgetRendered;
  renderActivity?: (
    activity: WidgetActivity,
    helpers: WidgetRenderHelpers,
  ) => WidgetRendered;
  formatApprovalPreview?: (
    preview: string,
    approval: Approval,
    helpers: WidgetRenderHelpers,
  ) => WidgetRendered;
}>;
export type WidgetState = "idle" | "running" | "awaiting-approval" | "error";
export type WidgetRunDetail = Readonly<{
  conversationId: string;
  runId: string;
}>;
export type WidgetRunEndDetail = WidgetRunDetail &
  Readonly<{ status: "completed" | "failed" | "cancelled" }>;
export type WidgetReadyDetail = Readonly<{ conversationId: string }>;
export type WidgetMessageDetail = WidgetRunDetail &
  Readonly<{ text: string; steering: boolean }>;
export type WidgetApprovalDetail = WidgetRunDetail &
  Readonly<{ approvalId: string; preview: string }>;
export type WidgetApprovalDecidedDetail = WidgetRunDetail &
  Readonly<{ approvalId: string; approved: boolean; remember: boolean }>;
export type WidgetErrorDetail = Readonly<{
  conversationId: string;
  runId?: string;
  kind:
    "run" | "connection" | "load" | "cancel" | "decision" | "steer" | "render";
  code?: string;
  message: string;
}>;
export type WidgetEventMap = {
  "yada-ready": WidgetReadyDetail;
  "yada-run": WidgetRunDetail;
  "yada-run-end": WidgetRunEndDetail;
  "yada-message": WidgetMessageDetail;
  "yada-approval": WidgetApprovalDetail;
  "yada-approval-decided": WidgetApprovalDecidedDetail;
  "yada-error": WidgetErrorDetail;
};
export type Emit = <K extends keyof WidgetEventMap>(
  type: K,
  detail: WidgetEventMap[K],
) => void;
export interface YadaWidget extends HTMLElement {
  configure(options: WidgetOptions): void;
  resume(runId: string): Promise<void>;
}
