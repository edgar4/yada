import type { Source } from "../core/content.js";
import { externalLink } from "./markdown.js";

export const part = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  name: string,
  className?: string,
) => {
  const element = document.createElement(tag);
  element.setAttribute("part", name);
  if (className) element.className = className;
  return element;
};
export const slot = (name: string) => {
  const element = document.createElement("slot");
  element.name = name;
  return element;
};
const faceMarkup = `<svg class="face" viewBox="0 0 120 120" aria-hidden="true"><circle class="face-background" cx="60" cy="60" r="60"/><g class="face-features" data-mood="neutral"><path d="M30 32Q45 46 60 60M90 32Q75 46 60 60M60 60V90"/><circle class="face-dot" cx="60" cy="60" r="9"/></g><g class="face-features" data-mood="thinking"><path d="M50 40V42M74 40V42M52 80Q64 76 76 80"/></g><g class="face-features" data-mood="smile"><path d="M44 42V54M76 42V54M40 72Q60 92 80 72"/></g><g class="face-features" data-mood="wink"><path d="M44 42V54M67 52Q76 38 85 52M42 74Q62 90 80 70"/></g></svg>`;
export function createFace() {
  const template = document.createElement("template");
  template.innerHTML = faceMarkup;
  return template.content;
}
export function sendIconSlot(): HTMLSlotElement {
  const element = slot("send-icon");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", "M3 20.5 21 12 3 3.5V10l12 2-12 2z");
  svg.append(path);
  element.append(svg);
  return element;
}
const sheets = new Map<string, CSSStyleSheet>();
export function sheetFor(css: string): CSSStyleSheet {
  let sheet = sheets.get(css);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    sheets.set(css, sheet);
  }
  return sheet;
}

export function sourceList(sources: readonly Source[], label: string): Node {
  const links = sources.filter((source) => /^https?:\/\//i.test(source.url));
  if (!links.length) return document.createDocumentFragment();
  const list = part("ol", "sources", "sources");
  list.setAttribute("aria-label", label);
  for (const source of links) {
    const link = externalLink(source.url);
    link.setAttribute("part", "source");
    link.textContent = source.title || link.hostname;
    const item = document.createElement("li");
    item.append(link);
    list.append(item);
  }
  return list;
}
export function growPrompt(prompt: HTMLTextAreaElement, autoGrow: boolean) {
  prompt.rows = autoGrow ? 1 : 2;
  prompt.toggleAttribute("data-auto-grow", autoGrow);
  if (!autoGrow || CSS.supports("field-sizing", "content")) {
    prompt.style.removeProperty("height");
    return;
  }
  prompt.style.height = "auto";
  prompt.style.height = `${String(
    prompt.scrollHeight + prompt.offsetHeight - prompt.clientHeight,
  )}px`;
}
