import { expect, it } from "vitest";
import { storageFixture } from "./helpers/storage.js";
import {
  computerTool,
  createFakeComputer,
  createFakeProvider,
  createHandler,
  createScreenStore,
  createWorker,
} from "../src/index.js";

const call = (args: Record<string, unknown>) => ({
  content: "",
  toolCalls: [{ id: "c1", name: "computer", args }],
  finishReason: "tool_calls" as const,
});

it("serves the latest screenshot of a run awaiting approval and drops it when the run ends", async () => {
  const s = await storageFixture("sqlite");
  const screens = createScreenStore(1);
  const shot = (data: string) => ({
    type: "image" as const,
    mimeType: "image/png" as const,
    data,
  });
  const computer = createFakeComputer({
    width: 640,
    height: 400,
    screens: [shot("c2NyZWVu"), shot("em9vbQ==")],
  });
  const steps = [
    call({ action: "screenshot" }),
    call({ action: "zoom", region: [0, 0, 10, 10] }),
    call({ action: "left_click", coordinate: [1, 1] }),
  ];
  const provider = createFakeProvider(
    (request) =>
      steps[request.messages.filter((m) => m.role === "tool").length] ?? {
        content: "Done",
        toolCalls: [],
        finishReason: "stop",
      },
  );
  const tool = computerTool({
    computer,
    authorize: () => Promise.resolve(true),
  });
  const worker = createWorker({
    storage: s.storage,
    screens,
    profiles: {
      v1: { provider, tools: [tool], system: "Help" },
      v2: {
        provider: createFakeProvider((request) =>
          request.messages.some((m) => m.role === "tool")
            ? { content: "Done", toolCalls: [], finishReason: "stop" }
            : call({ action: "screenshot" }),
        ),
        tools: [tool],
        system: "Help",
      },
    },
  });
  const handler = createHandler({
    storage: s.storage,
    screens,
    origins: [],
    authenticate: () => Promise.resolve(s.identity),
    authorizeProfile: () => Promise.resolve(true),
  });
  const screen = (conversation: string) =>
    handler(
      new Request(
        `http://localhost/v1/conversations/${conversation}/runs/run/screen`,
      ),
    );
  try {
    for (const conversation of ["one", "two"]) {
      await s.storage.jobs.submit(s.identity, conversation, {
        id: "run",
        profileId: "v1",
        input: "Look",
      });
      expect((await screen(conversation)).status).toBe(404);
      await worker.tick();
    }
    const response = await screen("two");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("screen");
    expect((await screen("one")).status).toBe(404);
    expect(
      JSON.stringify(
        (await s.storage.jobs.load(s.identity, "two", "run"))?.events,
      ),
    ).not.toContain("image");

    await s.storage.jobs.submit(s.identity, "three", {
      id: "run",
      profileId: "v2",
      input: "Look",
    });
    await worker.tick();
    expect(
      (await s.storage.jobs.load(s.identity, "three", "run"))?.status,
    ).toBe("completed");
    expect((await screen("three")).status).toBe(404);
  } finally {
    await worker.stop();
  }
});
