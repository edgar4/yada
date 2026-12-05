import { stripVTControlCharacters as plain } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { printer } from "../src/cli/chat.js";
import { renderMarkdown, renderStream } from "../src/cli/markdown.js";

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
          "  - nested_name stays",
          "> quoted",
          "---",
          "```ts",
          "const a = **b**;",
          "```",
          "2 * 3 * 4 and snake_case_name",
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
      "  • nested_name stays",
      "▎ quoted",
      "─".repeat(40),
      "│ const a = **b**;",
      "2 * 3 * 4 and snake_case_name",
      "\\u001b[2Kclear",
    ].join("\n"),
  );
  expect(plain(renderStream("**a**\n**b"))).toBe("a\n**b");
});

it("renders streamed text line by line", () => {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const out = printer(true);
  for (const delta of ["# Ti", "tle\n```\n**x**", "\n```\n- **y", "**"])
    out.onEvent({ type: "text_delta", delta });
  expect(plain(output)).toBe("Title\n│ **x**\n");
  out.final("ignored");
  expect(plain(output)).toBe("Title\n│ **x**\n• y\n");
  out.reset();
  output = "";
  out.final("**z**");
  expect(plain(output)).toBe("z\n");
});
