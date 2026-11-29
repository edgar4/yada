import { describe, expect, it } from "vitest";
import { drivers, storageFixture } from "./helpers/storage.js";
import { openDatabase } from "../src/storage/database.js";
import { recordStore } from "../src/storage/records.js";
import {
  conversationKey,
  eventKey as eventKeyOf,
} from "../src/storage/conversations.js";

const input = (id: string) => ({ id, profileId: "p", input: `Hi ${id}` });

describe.each(drivers)("job integrity on %s", (driver) => {
  const raw = async (
    s: Awaited<ReturnType<typeof storageFixture>>,
    use: (records: ReturnType<typeof recordStore>) => Promise<void>,
  ) => {
    const db = await openDatabase(s.config);
    try {
      await use(recordStore(db, s.config.encryptionKey));
    } finally {
      await db.destroy();
    }
  };

  it("skips writes that change nothing", async () => {
    const s = await storageFixture(driver);
    const key = conversationKey(s.identity, "chat");
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    await jobs.update(s.identity, "chat", "a", { type: "running" });
    await raw(s, async (records) => {
      const before = await records.read(key);
      await jobs.update(s.identity, "chat", "a", { type: "running" });
      expect((await records.read(key))?.revision).toBe(before?.revision);
      await jobs.update(
        s.identity,
        "chat",
        "a",
        { type: "completed", text: "ok" },
        { status: "completed", text: "ok" },
      );
      const done = await records.read(key);
      expect(done?.revision).toBe((before?.revision ?? 0) + 1);
      await jobs.update(s.identity, "chat", "a", { type: "running" });
      expect((await records.read(key))?.revision).toBe(done?.revision);
    });
  });

  it("serves load from a cache that follows writes and isolates callers", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    const first = await jobs.load(s.identity, "chat", "a");
    const second = await jobs.load(s.identity, "chat", "a");
    expect(second).toEqual(first);
    second?.events.push(second.events[0] as never);
    expect(await jobs.load(s.identity, "chat", "a")).toEqual(first);
    await jobs.update(s.identity, "chat", "a", { type: "running" });
    expect((await jobs.load(s.identity, "chat", "a"))?.status).toBe("running");
    await jobs.update(
      s.identity,
      "chat",
      "a",
      { type: "completed", text: "ok" },
      { status: "completed", text: "ok" },
    );
    await s.storage.retention.eraseConversation(s.identity, "chat");
    expect(await jobs.load(s.identity, "chat", "a")).toBeUndefined();
  });

  it("does not create a conversation when pruning a missing one", async () => {
    const s = await storageFixture(driver);
    expect(await s.storage.jobs.prune(s.identity, "none", Date.now())).toEqual(
      [],
    );
    await raw(s, async (records) => {
      expect(await records.read(conversationKey(s.identity, "none"))).toBe(
        undefined,
      );
    });
  });

  it("tolerates unknown fields from a newer node without failing jobs", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    const key = conversationKey(s.identity, "chat");
    await raw(s, async (records) => {
      const row = await records.read(key);
      const state = row?.value as { jobs: object[] };
      Object.assign(state, { newer: true });
      Object.assign(state.jobs[0] as object, { traceId: "t" });
      await records.write(key, state, row?.revision ?? 0, true);
      const eventKey = eventKeyOf(s.identity, "chat", "a", 1);
      const event = await records.read(eventKey);
      Object.assign((event?.value as { event: object }).event, { shard: 3 });
      await records.write(eventKey, event?.value, event?.revision ?? 0);
    });
    expect((await jobs.load(s.identity, "chat", "a"))?.status).toBe("queued");
    const pending = await jobs.pending();
    expect(pending.jobs.map((item) => item.job.status)).toEqual(["queued"]);
    expect(
      (await jobs.update(s.identity, "chat", "a", { type: "running" })).status,
    ).toBe("running");
    expect(await jobs.quarantined()).toMatchObject({ records: [] });
    await raw(s, async (records) => {
      expect(
        ((await records.read(key))?.value as { jobs: { status: string }[] })
          .jobs[0]?.status,
      ).toBe("running");
    });
  });

  it("still repairs genuinely corrupt rows", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    const key = conversationKey(s.identity, "chat");
    await raw(s, async (records) => {
      const row = await records.read(key);
      const state = row?.value as { jobs: object[] };
      Object.assign(state.jobs[0] as object, { createdAt: "bad" });
      await records.write(key, state, row?.revision ?? 0, true);
    });
    expect((await jobs.load(s.identity, "chat", "a"))?.status).toBe("failed");
  });
});
