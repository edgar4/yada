import { part } from "./dom.js";
import type { Approval, JobInput } from "../client/index.js";
import type { WidgetLabels } from "./labels.js";
import type { Emit } from "./messages.js";
import type {
  WidgetOptions,
  WidgetRenderHelpers,
  WidgetRendered,
} from "./types.js";

export type ApprovalHost = {
  options: () => WidgetOptions | undefined;
  input: () => JobInput | undefined;
  controller: () => AbortController | undefined;
  isCurrent: (controller: AbortController) => boolean;
  awaiting: () => boolean;
  enter: () => void;
  decide: (approved: boolean) => void;
  rendered: (build: () => WidgetRendered) => Node | undefined;
  helpers: WidgetRenderHelpers;
  emit: Emit;
};

export class ApprovalPanel {
  readonly element = part("div", "approval");
  id: string | undefined;
  private readonly preview = part("pre", "approval-preview");
  private readonly title = part("h3", "approval-title");
  private readonly remember = part("input", "remember-input");
  private readonly rememberLabel = part("label", "remember", "remember");
  private readonly approve = part("button", "approve", "approve");
  private readonly decline = part("button", "decline", "decline");
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: ApprovalHost) {
    this.element.setAttribute("role", "group");
    this.remember.type = "checkbox";
    this.rememberLabel.append(this.remember, document.createTextNode(""));
    this.approve.type = this.decline.type = "button";
    this.restoreCard();
    this.approve.addEventListener("click", () => {
      host.decide(true);
    });
    this.decline.addEventListener("click", () => {
      host.decide(false);
    });
  }

  get remembered(): boolean {
    return this.remember.checked;
  }

  disable(): void {
    this.approve.disabled = this.decline.disabled = true;
  }

  applyLabels(text: WidgetLabels): void {
    this.element.setAttribute("aria-label", text.approvalGroup);
    this.title.textContent = text.approvalTitle;
    this.approve.textContent = text.approve;
    this.decline.textContent = text.decline;
    this.rememberLabel.lastChild?.replaceWith(
      document.createTextNode(text.remember),
    );
  }

  clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  show(approval: Approval, quiet = false): void {
    const { host } = this;
    this.id = approval.id;
    this.remember.checked = false;
    const canRemember = (approval.remember ?? ["run"]).includes("run");
    this.rememberLabel.hidden = !canRemember;
    const disabled = approval.status !== "pending";
    const controller = host.controller();
    if (controller) this.watchExpiry(approval, controller);
    this.approve.disabled = this.decline.disabled = disabled;
    const options = host.options();
    const { renderApproval, formatApprovalPreview } = options ?? {};
    const card =
      renderApproval &&
      host.rendered(() =>
        renderApproval(
          approval,
          {
            disabled,
            canRemember,
            approve: (choice) => {
              if (this.approve.disabled) return;
              this.remember.checked = choice?.remember ?? false;
              host.decide(true);
            },
            decline: () => {
              if (!this.decline.disabled) host.decide(false);
            },
          },
          host.helpers,
        ),
      );
    if (card) this.element.replaceChildren(card);
    else {
      this.restoreCard();
      this.preview.replaceChildren(
        (formatApprovalPreview &&
          host.rendered(() =>
            formatApprovalPreview(approval.preview, approval, host.helpers),
          )) ??
          approval.preview,
      );
    }
    host.enter();
    if (quiet) return;
    if (card) {
      const focusable = this.element.querySelector<HTMLElement>(
        "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]",
      );
      if (focusable) focusable.focus();
      else {
        this.element.tabIndex = -1;
        this.element.focus();
      }
    } else this.approve.focus();
    const input = host.input();
    if (options && input)
      host.emit("yada-approval", {
        conversationId: options.conversationId,
        runId: input.id,
        approvalId: approval.id,
        preview: approval.preview,
      });
  }

  private restoreCard(): void {
    this.element.replaceChildren(
      this.title,
      this.preview,
      this.rememberLabel,
      this.approve,
      this.decline,
    );
  }

  private watchExpiry(approval: Approval, controller: AbortController): void {
    this.clearTimer();
    if (approval.status !== "pending") return;
    this.timer = setTimeout(
      () => {
        void this.recheck(approval.id, controller);
      },
      Math.max(approval.expiresAt - Date.now(), 0),
    );
  }

  private async recheck(
    approvalId: string,
    controller: AbortController,
  ): Promise<void> {
    const { host } = this;
    const options = host.options();
    const input = host.input();
    if (!options || !input || !host.isCurrent(controller)) return;
    try {
      const approval = await options.client.getApproval(
        options.conversationId,
        input.id,
        approvalId,
        controller.signal,
      );
      if (
        host.isCurrent(controller) &&
        this.id === approvalId &&
        host.awaiting() &&
        approval.status !== "pending"
      )
        this.show(approval, true);
    } catch {
      return;
    }
  }
}
