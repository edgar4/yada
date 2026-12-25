import { build } from "esbuild";

export async function widgetBundle() {
  const result = await build({
    stdin: {
      contents:
        'export * from "./src/client/index.ts"; export * from "./src/widget/index.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "Yada",
    target: "es2022",
  });
  const script = result.outputFiles[0]?.text;
  if (!script) throw new Error("Missing widget bundle");
  return script;
}
