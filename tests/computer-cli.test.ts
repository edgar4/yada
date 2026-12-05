import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import {
  computerTool,
  createCodingAgent,
  createFakeComputer,
  createFakeProvider,
  type ProviderRequest,
} from "../src/index.js";
import { commands } from "../src/cli/coding.js";
import { startComputer } from "../src/cli/computer.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yada-computer-cli-"));
  vi.stubEnv("YADA_HOME", await mkdtemp(join(tmpdir(), "yada-home-")));
});

async function agentWith(answer: "yes" | "no" | "always") {
  const computer = createFakeComputer({ width: 640, height: 400 });
  const requests: ProviderRequest[] = [];
  const provider = createFakeProvider((request) => {
    requests.push(request);
    return request.messages.at(-1)?.role === "tool"
      ? { content: "done", toolCalls: [], finishReason: "stop" }
      : {
          content: "",
          toolCalls: [
            {
              id: `c${String(requests.length)}`,
              name: "computer",
              args: { action: "left_click", coordinate: [10, 10] },
            },
          ],
          finishReason: "tool_calls",
        };
  });
  const approve = vi.fn(() => Promise.resolve(answer));
  const agent = await createCodingAgent({ root, provider, approve });
  agent.tools = [
    computerTool({ computer, authorize: () => Promise.resolve(true) }),
  ];
  const send = () => agent.send("click", AbortSignal.timeout(10_000));
  return { agent, approve, computer, requests, send };
}

it("asks before computer actions according to the permission mode", async () => {
  const s = await agentWith("always");
  await s.send();
  await s.send();
  expect(s.approve).toHaveBeenCalledOnce();
  expect(s.approve).toHaveBeenCalledWith({
    tool: "computer",
    rule: "computer",
    preview:
      'Allow the computer action {"action":"left_click","coordinate":[10,10]}?',
  });
  expect(s.computer.actions).toHaveLength(2);
  expect(s.requests[0]?.system).toContain("untrusted");
  s.agent.tools = [...s.agent.tools];
  await s.send();
  expect(s.approve).toHaveBeenCalledTimes(2);

  const declined = await agentWith("no");
  await declined.send();
  declined.agent.mode = "read-only";
  await declined.send();
  expect(declined.approve).toHaveBeenCalledOnce();
  expect(declined.computer.actions).toHaveLength(0);

  const auto = await agentWith("no");
  auto.agent.mode = "auto";
  await auto.send();
  expect(auto.approve).not.toHaveBeenCalled();
  expect(auto.computer.actions).toHaveLength(1);
});

it("switches the computer with /computer and closes the previous one", async () => {
  const agent = await createCodingAgent({
    root,
    provider: createFakeProvider(() => ({
      content: "",
      toolCalls: [],
      finishReason: "stop",
    })),
    approve: () => Promise.resolve("no"),
  });
  const close = vi.fn(() => Promise.resolve());
  const tool = computerTool({
    computer: createFakeComputer({ width: 10, height: 10 }),
    authorize: () => Promise.resolve(true),
  });
  const handlers = commands(agent, { provider: "ollama", model: "m" }, (kind) =>
    Promise.resolve({ kind, tools: [tool], note: `started ${kind}`, close }),
  );
  expect(await handlers.run("/computer", "")).toBe(
    "Computer is off. Choose one of: browser, docker, off",
  );
  expect(await handlers.run("/computer docker", "")).toBe("started docker");
  expect(agent.tools).toEqual([tool]);
  expect(await handlers.run("/computer browser", "")).toBe("started browser");
  expect(close).toHaveBeenCalledOnce();
  expect(await handlers.run("/computer", "")).toContain("Computer is browser.");
  expect(await handlers.run("/computer off", "")).toBe("Computer off.");
  expect(close).toHaveBeenCalledTimes(2);
  expect(agent.tools).toEqual([]);
});

it("starts a docker sandbox with a local noVNC port and removes it on close", async () => {
  const docker = join(root, "docker");
  await writeFile(
    docker,
    `#!/bin/sh\necho "$@" >> "${root}/log"\n[ "$1" = exec ] && echo "1280 800"\n[ "$1" = inspect ] && echo "No such container" >&2 && exit 1\nexit 0\n`,
  );
  await chmod(docker, 0o755);
  const started = await startComputer("docker", { docker, image: "img" });
  expect(started.note).toMatch(/http:\/\/127\.0\.0\.1:\d+\/vnc\.html/);
  await started.close();
  const log = await readFile(join(root, "log"), "utf8");
  expect(log).toMatch(
    /run -d --name yada-cli-\w+ -p 127\.0\.0\.1:\d+:6080 img/,
  );
  expect(log).toMatch(/rm -f yada-cli-\w+/);
});

it("opens a browser with the browser tool", { timeout: 30_000 }, async () => {
  const started = await startComputer("browser", { headless: true });
  try {
    expect(started.tools.map((tool) => tool.spec.name)).toEqual(["browser"]);
    const [browser] = started.tools;
    if (browser?.effect !== "read") throw new Error("browser is not a read");
    expect(
      await browser.execute(
        { action: "navigate", url: "file:///etc/passwd" },
        { actorId: "a", tenantId: "t" },
        AbortSignal.timeout(5000),
        {
          addUsage: () => undefined,
          maxOutput: 1000,
          ask: () => Promise.resolve({ action: "accept", content: {} }),
        },
      ),
    ).toContain('"error":"refused"');
  } finally {
    await started.close();
  }
});

it("reports a computer that fails to start", async () => {
  const agent = await createCodingAgent({
    root,
    provider: createFakeProvider(() => ({
      content: "",
      toolCalls: [],
      finishReason: "stop",
    })),
    approve: () => Promise.resolve("no"),
  });
  const handlers = commands(agent, { provider: "ollama", model: "m" }, () =>
    Promise.reject(new Error("docker not found")),
  );
  expect(await handlers.run("/computer docker", "")).toBe(
    "Could not start the computer: docker not found",
  );
});
