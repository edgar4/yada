import { writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { traceScenario } from "../evals/trace.js";
import { readTrace } from "../trace/format.js";

export const evalUsage = `Usage: yada eval from-trace <trace.jsonl> --name <name> [--out <scenario.ts>]
Writes an eval scenario that replays the recorded run. Edit its expect block to describe what should have happened.`;

export async function evalCommand(args: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { name: { type: "string" }, out: { type: "string" } },
    });
  } catch {
    console.error(evalUsage);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, file, ...extra] = positionals;
  if (command !== "from-trace" || !file || extra.length || !values.name) {
    console.error(evalUsage);
    return 2;
  }
  const { expect } = traceScenario(await readTrace(file), {
    name: values.name,
  });
  const path = relative(
    values.out ? dirname(resolve(values.out)) : process.cwd(),
    resolve(file),
  );
  const url = isAbsolute(path)
    ? pathToFileURL(path).href
    : `./${path.split(sep).map(encodeURIComponent).join("/")}`;
  const source = `import { fileURLToPath } from "node:url";
import { traceScenario } from "@edgaralochi/yada/evals";
import { readTrace } from "@edgaralochi/yada/trace";

const trace = await readTrace(
  fileURLToPath(new URL(${JSON.stringify(url)}, import.meta.url)),
);

export default traceScenario(trace, {
  name: ${JSON.stringify(values.name)},
  expect: ${JSON.stringify(expect, null, 2).replaceAll("\n", "\n  ")},
});
`;
  if (values.out) await writeFile(values.out, source);
  else process.stdout.write(source);
  return 0;
}
