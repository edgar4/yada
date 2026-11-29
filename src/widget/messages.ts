import { sanitize } from "./sanitize.js";
import { markdown } from "./markdown.js";
import { part, sourceList } from "./dom.js";
import type { Source } from "../core/content.js";
import type { WidgetLabels } from "./labels.js";
import type {
  WidgetEventMap,
  WidgetOptions,
  WidgetRenderHelpers,
  WidgetRendered,
} from "./types.js";

export type Emit = <K extends keyof WidgetEventMap>(
  type: K,
  detail: WidgetEventMap[K],
) => void;
export type MessageHost = {
  options: () => WidgetOptions | undefined;
  labels: () => WidgetLabels;
  emit: Emit;
  update: () => void;
};

export class MessageLog {
  readonly log = part("div", "log", "log");
  readonly empty = part("div", "empty", "empty");
  readonly activity = part("div", "activity", "activity");
  readonly helpers: WidgetRenderHelpers;
  live: HTMLElement | undefined;
  private text = "";
  private frame = 0;
  private broken = false;
  private errors = 0;
  private pinned = true;

  constructor(private readonly host: MessageHost) {
    this.helpers = {
      markdown,
      text: (text) => document.createTextNode(text),
      sources: (sources) => this.sourceList(sources),
    };
    this.log.setAttribute("role", "log");
    this.log.setAttribute("aria-live", "polite");
    this.log.setAttribute("aria-relevant", "additions");
    this.log.addEventListener("scroll", () => {
      this.pinned = this.atBottom();
    });
    this.log.append(this.empty);
    this.activity.hidden = true;
  }

  reset(): void {
    this.log.replaceChildren(this.empty);
    this.cancelFrame();
    this.live = undefined;
    this.text = "";
    this.broken = false;
    this.pinned = true;
    this.clearActivity();
  }

  rendered(build: () => WidgetRendered): Node | undefined {
    try {
      const output = build();
      if (output === null || output === undefined) return undefined;
      return typeof output === "string"
        ? document.createTextNode(output)
        : sanitize(output);
    } catch (error) {
      this.errors++;
      const options = this.host.options();
      if (options)
        this.host.emit("yada-error", {
          conversationId: options.conversationId,
          kind: "render",
          message: error instanceof Error ? error.message : String(error),
        });
      return undefined;
    }
  }

  append(
    text: string,
    role: "user" | "assistant",
    sources?: readonly Source[],
  ): void {
    this.empty.remove();
    const custom =
      role === "assistant" && this.broken
        ? undefined
        : this.content(text, role, false, sources);
    if (role === "assistant") this.broken = false;
    const bubble = part(
      role === "user" && !custom ? "p" : "div",
      `message ${role}`,
      role,
    );
    if (role === "user") {
      const speaker = document.createElement("span");
      speaker.className = "speaker visually-hidden";
      speaker.textContent = this.host.labels().you;
      bubble.append(speaker, custom ?? text);
    } else
      bubble.append(
        custom ?? markdown(text),
        ...(custom ? [] : [this.sourceList(sources ?? [])]),
      );
    this.log.append(bubble);
    if (role === "user") this.pinned = true;
    this.scrollToEnd();
  }

  addDelta(text: string): void {
    this.text += text;
    this.clearActivity();
    if (!this.live) {
      this.empty.remove();
      this.broken = false;
      this.live = part("div", "message assistant", "assistant");
      this.live.setAttribute("aria-hidden", "true");
      this.log.append(this.live);
      this.host.update();
    }
    this.frame ||= requestAnimationFrame(() => {
      this.renderLive();
    });
  }

  clearLive(): void {
    this.cancelFrame();
    this.live?.remove();
    this.live = undefined;
    this.text = "";
    if (!this.log.children.length) this.log.append(this.empty);
  }

  showActivity(node: Node | undefined): void {
    this.activity.replaceChildren(...(node ? [node] : []));
    this.activity.hidden = !node;
  }

  clearActivity(): void {
    this.activity.replaceChildren();
    this.activity.hidden = true;
  }

  cancelFrame(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private sourceList(sources: readonly Source[]): Node {
    return sourceList(sources, this.host.labels().sources);
  }

  private content(
    text: string,
    role: "user" | "assistant",
    streaming: boolean,
    sources: readonly Source[] = [],
  ): Node | undefined {
    const render = this.host.options()?.renderMessage;
    return (
      render &&
      this.rendered(() =>
        render({ role, text, streaming, sources }, this.helpers),
      )
    );
  }

  private atBottom(): boolean {
    const { log } = this;
    return log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
  }

  private scrollToEnd(): void {
    if (this.pinned) this.log.scrollTop = this.log.scrollHeight;
  }

  private renderLive(): void {
    this.frame = 0;
    if (!this.live) return;
    const errors = this.errors;
    const custom = this.broken
      ? undefined
      : this.content(this.text, "assistant", true);
    if (this.errors !== errors) this.broken = true;
    this.live.replaceChildren(custom ?? markdown(this.text));
    this.scrollToEnd();
  }
}
