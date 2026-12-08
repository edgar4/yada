import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import { useRef, useState } from "react";
import type { Trace } from "../trace/format.js";
import {
  traceRows,
  traceSummary,
  type Line,
  type Pricing,
} from "./trace-view.js";

const style = (line: Line) =>
  line.tone === "dim"
    ? { dimColor: true }
    : line.tone === "red" || line.tone === "green"
      ? { color: line.tone }
      : line.tone === "bold"
        ? { bold: true }
        : {};

function Viewer({ trace, pricing }: { trace: Trace; pricing?: Pricing }) {
  const { exit } = useApp();
  const { stdout } = useStdout() as { stdout: { rows?: number } };
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState(0);
  const top = useRef(0);
  const rows = traceRows(trace, open, pricing);
  const index = Math.min(selected, rows.length - 1);
  useInput((input, key) => {
    const row = rows[index];
    if (input === "q" || key.escape) exit();
    else if (key.upArrow || input === "k") setSelected(Math.max(0, index - 1));
    else if (key.downArrow || input === "j")
      setSelected(Math.min(rows.length - 1, index + 1));
    else if (
      row &&
      (key.return ||
        input === " " ||
        (key.rightArrow && !row.open) ||
        (key.leftArrow && row.open))
    ) {
      const next = new Set(open);
      if (row.open) next.delete(row.key);
      else next.add(row.key);
      setOpen(next);
    }
  });
  const lines = rows.flatMap((row, n) =>
    row.lines.map((line, i) => ({ line, n, key: `${row.key}:${String(i)}` })),
  );
  const height = Math.max(5, (stdout.rows ?? 24) - 4);
  const start = lines.findIndex((line) => line.n === index);
  const size = rows[index]?.lines.length ?? 1;
  if (start < top.current) top.current = start;
  else if (start + size > top.current + height)
    top.current = Math.min(start, start + size - height);
  return (
    <Box flexDirection="column">
      {traceSummary(trace, pricing).map((line, i) => (
        <Text key={i} wrap="truncate" {...style(line)}>
          {line.text}
        </Text>
      ))}
      {lines
        .slice(top.current, top.current + height)
        .map(({ line, n, key }) => (
          <Text
            key={key}
            wrap="truncate"
            {...style(line)}
            inverse={n === index && key.endsWith(":0")}
          >
            {line.text || " "}
          </Text>
        ))}
      <Text dimColor>↑↓ move · enter expand · q quit</Text>
    </Box>
  );
}

export async function showTrace(trace: Trace, pricing?: Pricing) {
  await render(<Viewer trace={trace} {...(pricing ? { pricing } : {})} />, {
    interactive: true,
  }).waitUntilExit();
}
