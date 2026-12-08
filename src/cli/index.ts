#!/usr/bin/env node
import { createStarter, runCommand } from "./init.js";
import { qualifyMcp, qualifyUsage } from "./qualify-mcp.js";
import { codingUsage, startCoding } from "./coding.js";
import { traceCommand, traceUsage } from "./trace.js";
import { evalCommand, evalUsage } from "./eval.js";
import { readFile } from "node:fs/promises";

const usage =
  codingUsage +
  "\n\nUsage: yada init [directory] [--no-install]\nCreates a new standalone agent (default directory: yada-agent).\n" +
  qualifyUsage +
  "\n" +
  traceUsage +
  "\n" +
  evalUsage;
try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? "")) {
    console.log(usage);
  } else if (args.length === 1 && ["--version", "-v"].includes(args[0] ?? "")) {
    console.log(
      process.env.YADA_BUILD_VERSION ??
        (
          JSON.parse(
            await readFile(
              new URL("../../package.json", import.meta.url),
              "utf8",
            ),
          ) as { version: string }
        ).version,
    );
  } else if (args[0] === "init" && process.env.YADA_BUILD_VERSION) {
    throw new Error("Create a new agent app with: npx @edgaralochi/yada init");
  } else if (args[0] === "trace") {
    process.exitCode = await traceCommand(args.slice(1));
  } else if (args[0] === "eval") {
    process.exitCode = await evalCommand(args.slice(1));
  } else if (args[0] !== "init" && args[0] !== "qualify-mcp") {
    process.exitCode = await startCoding(args);
  } else if (args[0] === "qualify-mcp") {
    process.exitCode = await qualifyMcp(args.slice(1));
  } else {
    const rest = args.slice(1);
    const positional = rest.filter((arg) => !arg.startsWith("-"));
    if (
      positional.length > 1 ||
      rest.some((arg) => arg.startsWith("-") && arg !== "--no-install") ||
      rest.filter((arg) => arg === "--no-install").length > 1
    )
      throw new Error(usage);
    const directory = await createStarter(positional[0] ?? "yada-agent");
    if (!rest.includes("--no-install")) {
      try {
        await runCommand(
          process.platform === "win32" ? "npm.cmd" : "npm",
          ["install", "--no-audit", "--no-fund"],
          directory,
        );
      } catch (error) {
        throw new Error(
          `Starter created at ${directory}, but dependency installation failed. Run npm install in that directory to retry; your configuration has been retained.`,
          { cause: error },
        );
      }
    }
    console.log(
      `Created ${directory}. Set your provider credentials in .env, then run ${rest.includes("--no-install") ? "npm install and " : ""}npm start from that directory.`,
    );
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Unable to initialize Yada.",
  );
  process.exitCode = 1;
}
