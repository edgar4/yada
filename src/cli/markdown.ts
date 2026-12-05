import { stripVTControlCharacters, styleText } from "node:util";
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
        /!?\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g,
        (_, label: string, url: string) =>
          `${label} (${style("underline", url)})`,
      )
      .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, (_, inner: string) =>
        style("strikethrough", inner),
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

const tableRow = /^\s*\|.*\|\s*$/;
const tableRule = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/;
const wide =
  /\p{Emoji_Presentation}|️|[ᄀ-ᅟ⺀-〾ぁ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]/u;
const graphemes = new Intl.Segmenter();
const width = (text: string) =>
  [...graphemes.segment(stripVTControlCharacters(text))].reduce(
    (size, { segment }) =>
      size +
      (wide.test(segment) ? 2 : /^[\p{M}\p{Cf}]+$/u.test(segment) ? 0 : 1),
    0,
  );
const cells = (row: string) =>
  row
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());

function table(rows: readonly string[]) {
  const aligns = cells(rows[1] ?? "").map((cell) =>
    cell.endsWith(":") ? (cell.startsWith(":") ? 0.5 : 1) : 0,
  );
  const body = [rows[0] ?? "", ...rows.slice(2)].map((row) =>
    cells(row).map(inline),
  );
  const widths = aligns.map((_, column) =>
    Math.max(...body.map((row) => width(row[column] ?? ""))),
  );
  const line = (row: readonly string[]) =>
    widths
      .map((size, column) => {
        const text = row[column] ?? "";
        const gap = size - width(text);
        const left = Math.floor(gap * (aligns[column] ?? 0));
        return " ".repeat(left) + text + " ".repeat(gap - left);
      })
      .join(style("dim", " │ "));
  const [head = [], ...rest] = body;
  return [
    style("bold", line(head)),
    style("dim", widths.map((size) => "─".repeat(size)).join("─┼─")),
    ...rest.map(line),
  ]
    .map((text) => `${text}\n`)
    .join("");
}

function block(text: string) {
  const heading = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(text);
  if (heading) return style("bold", style("cyan", inline(heading[1] ?? "")));
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(text))
    return style("dim", "─".repeat(40));
  const quote = /^\s*((?:>\s?)+)(.*)$/.exec(text);
  if (quote) {
    const depth = (quote[1] ?? "").split(">").length - 1;
    return `${style("dim", "▎ ".repeat(depth))}${style("dim", style("italic", inline(quote[2] ?? "")))}`;
  }
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(text);
  if (bullet) return `${bullet[1] ?? ""}• ${inline(bullet[2] ?? "")}`;
  return inline(text);
}

const paragraph = (text: string) =>
  text.trim() !== "" &&
  !/^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|([-*_])(\s*\2){2,}\s*$)/.test(text);

export function markdownStream() {
  let fence: string | undefined;
  let held: string[] = [];
  let partial = "";
  const release = () => {
    const lines = held;
    held = [];
    if (lines.length > 1 && tableRule.test(lines[1] ?? "")) return table(lines);
    return lines.map((text) => `${block(text)}\n`).join("");
  };
  const feed = (line: string) => {
    const text = printable(line);
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(text)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) {
        fence = undefined;
        return "";
      }
      return `${style("dim", "│")} ${style("cyan", text)}\n`;
    }
    const [first] = held;
    if (tableRow.test(text) && (first === undefined || tableRow.test(first))) {
      held.push(text);
      return "";
    }
    const underline = /^\s*(=+|-+)\s*$/.exec(text)?.[1];
    if (underline && first !== undefined && !tableRow.test(first)) {
      held = [];
      return `${block(`${underline.startsWith("=") ? "#" : "##"} ${first}`)}\n`;
    }
    const before = release();
    fence = /^\s*(`{3,}(?!.*`)|~{3,})/.exec(text)?.[1];
    if (fence) return before;
    if (paragraph(text)) {
      held = [text];
      return before;
    }
    return `${before}${block(text)}\n`;
  };
  return {
    push(delta: string) {
      const lines = (partial + delta).split("\n");
      partial = lines.pop() ?? "";
      return lines.map(feed).join("");
    },
    get partial() {
      return printable([...held, partial].join("\n"));
    },
    end() {
      const text = (partial ? feed(partial) : "") + release();
      partial = "";
      fence = undefined;
      return text;
    },
  };
}

export function renderMarkdown(text: string) {
  const stream = markdownStream();
  return (stream.push(text) + stream.end()).replace(/\n$/, "");
}
