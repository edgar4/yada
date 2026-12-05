import { styleText } from "node:util";
import { printable } from "./format.js";

type Format = Parameters<typeof styleText>[0] & string;

const style = (format: Format, text: string) => {
  const [open = "", close = ""] = styleText(format, "\0").split("\0");
  return close ? open + text.replaceAll(close, close + open) + close : text;
};
const escaped = (char: string) =>
  String.fromCharCode(0xe000 + char.charCodeAt(0));
const unescaped = (text: string, prefix = "") =>
  text.replace(
    /[\ue000-\ue07f]/g,
    (char) => prefix + String.fromCharCode(char.charCodeAt(0) - 0xe000),
  );

const inline = (text: string) => {
  const codes: string[] = [];
  return unescaped(
    text
      .replace(/\\([\\`*_[\]()#>~|!-])/g, (_, char: string) => escaped(char))
      .replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (...[, , code]: string[]) => {
        codes.push(unescaped((code ?? "").replace(/^ (.+) $/, "$1"), "\\"));
        return `\ue100${String(codes.length - 1)}\ue101`;
      })
      .replace(
        /!?\[([^\]\n]+)\]\(([^)\s]+)\)/g,
        (_, label: string, url: string) =>
          `${label} (${style("underline", url)})`,
      )
      .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, (_, inner: string) =>
        style("bold", style("italic", inner)),
      )
      .replace(
        /\*\*(?=\S)(.+?)(?<=\S)\*\*|(?<!\w)__(?=\S)(.+?)(?<=\S)__(?![\w.])/g,
        (_, a: string | undefined, b: string | undefined) =>
          style("bold", a ?? b ?? ""),
      )
      .replace(
        /(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])|(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?![\w.])/g,
        (_, a: string | undefined, b: string | undefined) =>
          style("italic", a ?? b ?? ""),
      )
      .replace(/\ue100(\d+)\ue101/g, (_, index: string) =>
        style("cyan", codes[Number(index)] ?? ""),
      ),
  );
};

export function markdownLines() {
  let fence: string | undefined;
  return (line: string): string | undefined => {
    const text = printable(line);
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(text)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        fence = undefined;
        return undefined;
      }
      return `${style("dim", "│")} ${style("cyan", text)}`;
    }
    fence = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(text)?.[1];
    if (fence) return undefined;
    const heading = /^#{1,6}\s+(.*)$/.exec(text);
    if (heading) return style("bold", style("cyan", inline(heading[1] ?? "")));
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text))
      return style("dim", "─".repeat(40));
    const quote = /^\s*>\s?(.*)$/.exec(text);
    if (quote)
      return `${style("dim", "▎")} ${style("dim", style("italic", inline(quote[1] ?? "")))}`;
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

export function markdownStream() {
  let render = markdownLines();
  let partial = "";
  const shown = (line: string) => {
    const text = render(line);
    return text === undefined ? "" : `${text}\n`;
  };
  return {
    push(delta: string) {
      const lines = (partial + delta).split("\n");
      partial = lines.pop() ?? "";
      return lines.map(shown).join("");
    },
    get partial() {
      return printable(partial);
    },
    end() {
      const text = partial ? shown(partial) : "";
      partial = "";
      render = markdownLines();
      return text;
    },
  };
}
