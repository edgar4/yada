import { expect, it } from "vitest";
import { createFakeProvider } from "../src/providers/fake.js";
import { createWorker } from "../src/service/worker.js";
import { readTrace, recordingHooks, recordSink } from "../src/entries/trace.js";
import { say } from "./helpers/fixtures.js";
import { storageFixture } from "./helpers/storage.js";

it("links worker traces to their run and conversation and erases them with it", async () => {
  const s = await storageFixture("sqlite");
  for (const [conversation, id] of [
    ["chat", "one"],
    ["other", "two"],
  ] as const)
    await s.storage.jobs.submit(s.identity, conversation, {
      id,
      profileId: "v1",
      input: "Hello",
    });
  const worker = createWorker({
    storage: s.storage,
    profiles: {
      v1: {
        provider: createFakeProvider(() => say("Done")),
        tools: [],
        system: "Help",
        hooks: ({ runId, conversationId }) =>
          recordingHooks(recordSink(s.storage.traces), {
            runId,
            conversationId,
          }),
      },
    },
  });
  try {
    await worker.tick();
    await worker.tick();
  } finally {
    await worker.stop();
  }
  const listed = await s.storage.traces.list(s.identity);
  expect(listed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ runId: "one", conversationId: "chat" }),
      expect.objectContaining({ runId: "two", conversationId: "other" }),
    ]),
  );
  const one = listed.find((item) => item.runId === "one");
  const { header } = await readTrace(
    await s.storage.traces.read(s.identity, one?.id ?? ""),
  );
  expect(header).toMatchObject({ runId: "one", conversationId: "chat" });
  await s.storage.retention.eraseConversation(s.identity, "chat");
  expect(await s.storage.traces.list(s.identity)).toEqual([
    expect.objectContaining({ runId: "two", conversationId: "other" }),
  ]);
  expect(await s.storage.traces.read(s.identity, one?.id ?? "")).toEqual([]);
});
