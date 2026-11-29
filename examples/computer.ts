import { chromium } from "@playwright/test";
import {
  computerSystem,
  computerTool,
  createProvider,
  playwrightComputer,
  providerConfigFromEnv,
  run,
} from "../src/index.js";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.setContent(`<form onsubmit="event.preventDefault();document.body.textContent='Thanks, '+this.name.value">
<label>Name <input name="name"></label> <button>Submit</button></form>`);
const result = await run({
  provider: createProvider(providerConfigFromEnv(process.env)),
  tools: [
    computerTool({
      computer: await playwrightComputer({ page, allowedDomains: [] }),
      authorize: () => Promise.resolve(true),
      mode: "auto",
    }),
  ],
  identity: { actorId: "local-demo", tenantId: "local-demo" },
  input: "Fill in the form with the name Ada and submit it.",
  system: computerSystem,
  signal: AbortSignal.timeout(300_000),
  limits: { maxRounds: 40, maxToolCalls: 80 },
});
console.log(result, await page.textContent("body"));
await browser.close();
if (result.status !== "completed") process.exitCode = 1;
