import { styleText } from "node:util";
import { printable } from "./format.js";

const dim = (text: string) => styleText("dim", text);

const inline = (text: string) =>
  text
    .split(/(`[^`\n]+`)/)
    .map((part, index) =>
      index % 2
        ? styleText("cyan", part.slice(1, -1))
        : part
            .replace(
              /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
              (_, label: string, url: string) =>
                `${label} (${styleText("underline", url)})`,
            )
            .replace(
              /\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__/g,
              (_, a: string | undefined, b: string | undefined) =>
                styleText("bold", a ?? b ?? ""),
            )
            .replace(
              /(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])|(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g,
              (_, a: string | undefined, b: string | undefined) =>
                styleText("italic", a ?? b ?? ""),
            ),
    )
    .join("");

export function markdownLines() {
  let fence: string | undefined;
  return (line: string): string | undefined => {
    const text = printable(line);
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? undefined : marker;
      return undefined;
    }
    if (fence) return `${dim("│")} ${styleText("cyan", text)}`;
    const heading = /^#{1,6}\s+(.*)$/.exec(text);
    if (heading) return styleText(["bold", "cyan"], inline(heading[1] ?? ""));
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text)) return dim("─".repeat(40));
    const quote = /^\s*>\s?(.*)$/.exec(text);
    if (quote)
      return `${dim("▎")} ${styleText(["dim", "italic"], inline(quote[1] ?? ""))}`;
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(text);
    if (bullet) return `${bullet[1] ?? ""}• ${inline(bullet[2] ?? "")}`;
    return inline(text);
  };
}

export const renderMarkdown = (text: string) =>
  text
    .split("\n")
    .map(markdownLines())
    .filter((line) => line !== undefined)
    .join("\n");

export function renderStream(text: string) {
  const cut = text.lastIndexOf("\n");
  const tail = printable(text.slice(cut + 1));
  return cut < 0 ? tail : `${renderMarkdown(text.slice(0, cut))}\n${tail}`;
}
