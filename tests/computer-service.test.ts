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

it("serves the latest computer screenshot of a run from memory", async () => {
  const s = await storageFixture("sqlite");
  const screens = createScreenStore(1);
  const computer = createFakeComputer({ width: 640, height: 400 });
  const provider = createFakeProvider((request) =>
    request.messages.some((message) => message.role === "tool")
      ? { content: "Done", toolCalls: [], finishReason: "stop" }
      : {
          content: "",
          toolCalls: [
            { id: "c1", name: "computer", args: { action: "screenshot" } },
          ],
          finishReason: "tool_calls",
        },
  );
  const worker = createWorker({
    storage: s.storage,
    screens,
    profiles: {
      v1: {
        provider,
        tools: [
          computerTool({ computer, authorize: () => Promise.resolve(true) }),
        ],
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
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await screen("one")).status).toBe(404);
    expect(
      JSON.stringify(
        (await s.storage.jobs.load(s.identity, "two", "run"))?.events,
      ),
    ).not.toContain("image");
  } finally {
    await worker.stop();
  }
});
