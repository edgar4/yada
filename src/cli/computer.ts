import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { writeTool } from "../core/action.js";
import { computerTool } from "../core/computer.js";
import type { Tool } from "../core/contracts.js";
import {
  playwrightComputer,
  type BrowserPage,
} from "../computer/playwright.js";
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
      newPage(options: {
        viewport: { width: number; height: number };
      }): Promise<BrowserPage & { goto(url: string): Promise<unknown> }>;
      close(): Promise<void>;
    }>;
  };
};

const allow = () => Promise.resolve(true);
const viewport = { width: 1280, height: 800 };

function playwrightPath() {
  try {
    return pathToFileURL(
      createRequire(join(process.cwd(), "package.json")).resolve("playwright"),
    ).href;
  } catch {
    return "playwright";
  }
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
  const computer = (driver: Parameters<typeof computerTool>[0]["computer"]) =>
    computerTool({ computer: driver, authorize: allow, mode: "ask" });
  if (kind === "browser") {
    const { chromium } = await optionalImport(
      () => import(playwrightPath()) as Promise<Chromium>,
      "playwright",
      "--computer browser",
    );
    const browser = await chromium.launch({
      headless: options.headless ?? false,
    });
    const page = await browser.newPage({ viewport });
    return {
      kind,
      tools: [
        computer(await playwrightComputer({ page })),
        writeTool({
          name: "open_url",
          description:
            "Open a web page in the computer's browser, which has no address bar.",
          version: "1",
          input: z.strictObject({ url: z.url({ protocol: /^https?$/ }) }),
          authorize: allow,
          prepare: ({ url }) =>
            Promise.resolve({ preview: `Open ${url}`, version: "1" }),
          execute: async ({ url }) => {
            await page.goto(url);
            return `Opened ${url}`;
          },
        }),
      ],
      note: "Opened a Chromium window for the computer tool.",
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
    tools: [computer(driver)],
    note: `Started container ${name}. Watch or take over at http://127.0.0.1:${String(port)}/vnc.html`,
    close: async () => {
      await promisify(execFile)(docker, ["rm", "-f", name]);
    },
  };
}
