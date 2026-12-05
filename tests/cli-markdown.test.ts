import { stripVTControlCharacters as plain, styleText } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { printer } from "../src/cli/chat.js";
import { markdownStream, renderMarkdown } from "../src/cli/markdown.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("renders markdown for the terminal", () => {
  expect(
    plain(
      renderMarkdown(
        [
          "### Plan to Fix:",
          "",
          "1.  **Node.js Version Mismatch:** the `engines` check in *init*",
          "*   **Fixed:** see [docs](https://x.dev/a) and __this__",
          "  - nested_name, __init__.py and foo__bar__baz stay",
          "***both*** and ![logo](a.png)",
          "\\*not italic\\* and `a\\_b`",
          "> quoted **bold** text",
          "---",
          "````md",
          "```js",
          "const a = **b**;",
          "```",
          "````",
          "```inline``` code",
          "2 * 3 * 4 and snake_case_name",
          "| a | b |",
          "\u001b[2Kclear",
        ].join("\n"),
      ),
    ),
  ).toBe(
    [
      "Plan to Fix:",
      "",
      "1.  Node.js Version Mismatch: the engines check in init",
      "• Fixed: see docs (https://x.dev/a) and this",
      "  • nested_name, __init__.py and foo__bar__baz stay",
      "both and logo (a.png)",
      "*not italic* and a\\_b",
      "▎ quoted bold text",
      "─".repeat(40),
      "│ ```js",
      "│ const a = **b**;",
      "│ ```",
      "inline code",
      "2 * 3 * 4 and snake_case_name",
      "| a | b |",
      "\\u001b[2Kclear",
    ].join("\n"),
  );
});

it("renders tables, underlined headings and nested quotes", () => {
  expect(
    plain(
      renderMarkdown(
        [
          "Title",
          "=====",
          "Sub",
          "---",
          "| Name | Count | Note |",
          "| :--- | ----: | :--: |",
          "| **a** | 1 | x \\| y |",
          "| bb | 22 | z |",
          "",
          "| not | a table |",
          "> > deep",
          "1. item",
          "---",
        ].join("\n"),
      ),
    ),
  ).toBe(
    [
      "Title",
      "Sub",
      "Name │ Count │ Note ",
      "─────┼───────┼──────",
      "a    │     1 │ x | y",
      "bb   │    22 │   z  ",
      "",
      "| not | a table |",
      "▎ ▎ deep",
      "1. item",
      "─".repeat(40),
    ].join("\n"),
  );
});

it("aligns wide characters and handles heading hashes, links and strikes", () => {
  expect(
    plain(
      renderMarkdown(
        [
          "## Done ##",
          "see [wiki](https://w.org/A_(b)) ~~old~~",
          "| k | v |",
          "|---|---|",
          "| 日本 | 🚀 |",
          "| é | ab |",
          "| 👨‍👩‍👧 | ❤️ |",
        ].join("\n"),
      ),
    ),
  ).toBe(
    [
      "Done",
      "see wiki (https://w.org/A_(b)) old",
      "k    │ v ",
      "─────┼───",
      "日本 │ 🚀",
      "é    │ ab",
      "👨‍👩‍👧   │ ❤️",
    ].join("\n"),
  );
  expect(renderMarkdown("~~x~~")).toBe(styleText("strikethrough", "x"));
});

it("keeps outer styles after inner ones end", () => {
  const shown = renderMarkdown("> a **b** c");
  const dim = styleText("dim", "\0").split("\0");
  if (!dim[1]) return;
  expect(shown).toContain(`${dim[1]}${dim[0] ?? ""} c`);
});

it("renders a stream line by line", () => {
  const stream = markdownStream();
  expect(plain(stream.push("# Ti"))).toBe("");
  expect(stream.partial).toBe("# Ti");
  expect(plain(stream.push("tle\n```\n**x**"))).toBe("Title\n");
  expect(plain(stream.end())).toBe("│ **x**\n");
  expect(plain(stream.push("**y**\n"))).toBe("");
  expect(stream.partial).toBe("**y**\n");
  expect(plain(stream.push("| a |\n"))).toBe("y\n");
  expect(plain(stream.push("|---|\n| b |\nafter"))).toBe("");
  expect(stream.partial).toBe("| a |\n|---|\n| b |\nafter");
  expect(plain(stream.end())).toBe("a\n─\nb\nafter\n");
});

it("prints streamed text with markdown and ends each line", () => {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const out = printer(true);
  for (const delta of ["# Ti", "tle\n- **y", "**"])
    out.onEvent({ type: "text_delta", delta });
  out.onEvent({ type: "model_finished" } as never);
  out.onEvent({ type: "text_delta", delta: "next" });
  out.final("ignored");
  expect(plain(output)).toBe("Title\n• y\nnext\n");
  out.reset();
  output = "";
  out.final("**z**");
  expect(plain(output)).toBe("z\n");
});
