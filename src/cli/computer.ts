import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { browserTool } from "../core/browser.js";
import { computerTool } from "../core/computer.js";
import type { Tool } from "../core/contracts.js";
import {
  playwrightBrowser,
  type BrowserContext,
} from "../computer/playwright-browser.js";
import { startDockerComputer } from "../computer/xdotool.js";
import { optionalImport } from "../optional.js";

export const computerKinds = ["browser", "docker"] as const;
export type ComputerKind = (typeof computerKinds)[number];
export const isComputerKind = (value: unknown): value is ComputerKind =>
  computerKinds.includes(value as ComputerKind);
export type StartedComputer = Readonly<{
  kind: ComputerKind;
  tools: readonly Tool[];
  note: string;
  close: () => Promise<void>;
}>;
type Chromium = {
  chromium: {
    launch(options: { headless: boolean }): Promise<{
      newContext(options: {
        viewport: { width: number; height: number };
      }): Promise<BrowserContext>;
      close(): Promise<void>;
    }>;
  };
};

const allow = () => Promise.resolve(true);
const viewport = { width: 1280, height: 800 };

function playwrightPath() {
  const require = createRequire(join(process.cwd(), "package.json"));
  for (const name of ["playwright", "@playwright/test"])
    try {
      return pathToFileURL(require.resolve(name)).href;
    } catch {
      continue;
    }
  return "playwright";
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return typeof address === "object" && address ? address.port : 6080;
}

export async function startComputer(
  kind: ComputerKind,
  options: { headless?: boolean; image?: string; docker?: string } = {},
): Promise<StartedComputer> {
  if (kind === "browser") {
    const { chromium } = await optionalImport(
      () => import(playwrightPath()) as Promise<Chromium>,
      "playwright",
      "--computer browser",
    );
    const browser = await chromium.launch({
      headless: options.headless ?? false,
    });
    let driver;
    try {
      driver = await playwrightBrowser({
        context: await browser.newContext({ viewport }),
      });
    } catch (error) {
      await browser.close();
      throw error;
    }
    return {
      kind,
      tools: [browserTool({ browser: driver, authorize: allow, mode: "ask" })],
      note: "Opened a Chromium window for the browser tool.",
      close: () => browser.close(),
    };
  }
  const docker = options.docker ?? "docker";
  const name = `yada-cli-${randomUUID().slice(0, 8)}`;
  const port = await freePort();
  const driver = await startDockerComputer({
    name,
    image: options.image ?? "yada-computer",
    args: ["-p", `127.0.0.1:${String(port)}:6080`],
    docker,
    signal: AbortSignal.timeout(60_000),
  });
  return {
    kind,
    tools: [computerTool({ computer: driver, authorize: allow, mode: "ask" })],
    note: `Started container ${name}. Watch or take over at http://127.0.0.1:${String(port)}/vnc.html`,
    close: async () => {
      await promisify(execFile)(docker, ["rm", "-f", name]);
    },
  };
}
