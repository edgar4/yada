import { describe, expect, it } from "vitest";
import { drivers, storageFixture } from "./helpers/storage.js";
import { openDatabase } from "../src/storage/database.js";
import { recordStore } from "../src/storage/records.js";
import {
  conversationKey,
  eventKey,
  retiredKey,
} from "../src/storage/conversations.js";
import { JobConflict } from "../src/storage/jobs.js";
import { backupStorage, restoreStorage } from "../src/storage/maintenance.js";

const input = (id: string) => ({ id, profileId: "p", input: `Hi ${id}` });
const done = { type: "completed", text: "ok" } as const;
const outcome = { status: "completed", text: "ok" } as const;

describe.each(drivers)("event records on %s", (driver) => {
  const raw = async <T>(
    s: Awaited<ReturnType<typeof storageFixture>>,
    use: (
      records: ReturnType<typeof recordStore>,
      count: (kind: string) => Promise<number>,
    ) => Promise<T>,
  ) => {
    const db = await openDatabase(s.config);
    try {
      return await use(
        recordStore(db, s.config.encryptionKey),
        async (kind) => (await db("yada_records").where({ kind })).length,
      );
    } finally {
      await db.destroy();
    }
  };

  it("appends events without rewriting the conversation row", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    const key = conversationKey(s.identity, "chat");
    await jobs.submit(s.identity, "chat", input("a"));
    await jobs.update(s.identity, "chat", "a", { type: "running" });
    await raw(s, async (records, count) => {
      const before = await records.read(key);
      for (let index = 0; index < 5; index++)
        await jobs.update(s.identity, "chat", "a", {
          type: "tool_started",
          tool: `t${String(index)}`,
        });
      expect((await records.read(key))?.revision).toBe(before?.revision);
      expect(await count("event")).toBe(7);
      expect(
        (before?.value as { jobs: { events: unknown[] }[] }).jobs[0]?.events,
      ).toEqual([]);
    });
    const job = await jobs.load(s.identity, "chat", "a");
    expect(job?.events.map((event) => event.sequence)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(job?.events.at(-1)).toMatchObject({ tool: "t4" });
  });

  it("assigns unique gapless sequences to concurrent appends", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        jobs.update(s.identity, "chat", "a", {
          type: "tool_started",
          tool: `t${String(index)}`,
        }),
      ),
    );
    const job = await jobs.load(s.identity, "chat", "a");
    expect(job?.events.map((event) => event.sequence)).toEqual(
      Array.from({ length: 13 }, (_, index) => index + 1),
    );
    await s.reopen();
    expect(
      (await s.storage.jobs.load(s.identity, "chat", "a"))?.events,
    ).toHaveLength(13);
  });

  it("reads an invalid event record as a placeholder", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    await jobs.update(s.identity, "chat", "a", { type: "running" });
    await raw(s, async (records) => {
      const key = eventKey(s.identity, "chat", "a", 2);
      const row = await records.read(key);
      await records.write(
        key,
        { key, event: { bogus: 1 } },
        row?.revision ?? 0,
      );
    });
    await s.reopen();
    const job = await s.storage.jobs.load(s.identity, "chat", "a");
    expect(job?.events.map((event) => event.type)).toEqual([
      "queued",
      "progress",
    ]);
  });

  it("does not append after a terminal event", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    await jobs.update(s.identity, "chat", "a", done, outcome);
    const late = await jobs.update(s.identity, "chat", "a", {
      type: "tool_started",
      tool: "x",
    });
    expect(late.events.map((event) => event.type)).toEqual([
      "queued",
      "completed",
    ]);
  });

  it("reads and migrates rows written with embedded events and a retired list", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    const job = await jobs.submit(s.identity, "chat", input("a"));
    const key = conversationKey(s.identity, "chat");
    const legacy = (sequence: number, type: string) => ({
      version: 1,
      sequence,
      at: Date.now(),
      type,
    });
    await raw(s, async (records, count) => {
      const row = await records.read(key);
      const state = row?.value as { jobs: object[] };
      await records.write(
        key,
        {
          ...state,
          retiredRuns: ["old"],
          jobs: [
            {
              ...state.jobs[0],
              status: "running",
              events: [legacy(1, "queued"), legacy(2, "running")],
            },
          ],
        },
        row?.revision ?? 0,
        true,
      );
      await records.remove(eventKey(s.identity, "chat", "a", 1));
      expect(await count("event")).toBe(0);
    });
    expect(job.status).toBe("queued");
    await s.reopen();
    const loaded = await s.storage.jobs.load(s.identity, "chat", "a");
    expect(loaded?.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect((await s.storage.jobs.pending()).jobs[0]?.job.events).toHaveLength(
      2,
    );
    await expect(
      s.storage.jobs.submit(s.identity, "chat", input("old")),
    ).rejects.toThrow(JobConflict);
    const progress = await s.storage.jobs.update(s.identity, "chat", "a", {
      type: "tool_started",
      tool: "t",
    });
    expect(progress.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    await raw(s, async (records, count) => {
      expect(await count("event")).toBe(1);
      const row = await records.read(key);
      expect((row?.value as { retiredRuns: string[] }).retiredRuns).toEqual([
        "old",
      ]);
    });
    const finished = await s.storage.jobs.update(
      s.identity,
      "chat",
      "a",
      done,
      outcome,
    );
    expect(finished.events.map((event) => event.sequence)).toEqual([
      1, 2, 3, 4,
    ]);
    await raw(s, async (records, count) => {
      expect(await count("event")).toBe(4);
      const row = await records.read(key);
      const state = row?.value as {
        retiredRuns: string[];
        jobs: { events: unknown[] }[];
      };
      expect(state.retiredRuns).toEqual([]);
      expect(state.jobs[0]?.events).toEqual([]);
      expect(await records.read(retiredKey(s.identity, "chat", "old"))).toEqual(
        expect.anything(),
      );
    });
    await s.reopen();
    expect(
      (await s.storage.jobs.load(s.identity, "chat", "a"))?.events,
    ).toEqual(finished.events);
    await expect(
      s.storage.jobs.submit(s.identity, "chat", input("old")),
    ).rejects.toThrow(JobConflict);
  });

  it("keeps pruned run ids unusable across restarts and drops their events", async () => {
    const s = await storageFixture(driver);
    const { jobs } = s.storage;
    await jobs.submit(s.identity, "chat", input("a"));
    await jobs.update(s.identity, "chat", "a", done, outcome);
    await jobs.submit(s.identity, "chat", input("b"));
    expect(await jobs.prune(s.identity, "chat", Date.now() + 1)).toEqual(["a"]);
    await raw(s, async (records, count) => {
      expect(await count("event")).toBe(1);
      expect(
        (await records.read(conversationKey(s.identity, "chat")))?.value,
      ).toMatchObject({ retiredRuns: [] });
    });
    await s.reopen();
    await expect(
      s.storage.jobs.submit(s.identity, "chat", input("a")),
    ).rejects.toThrow(JobConflict);
    expect(await s.storage.jobs.load(s.identity, "chat", "a")).toBeUndefined();
  });

  it("erases event records with the conversation and the actor", async () => {
    const s = await storageFixture(driver);
    const { jobs, retention } = s.storage;
    for (const chat of ["one", "two"]) {
      await jobs.submit(s.identity, chat, input("a"));
      await jobs.update(s.identity, chat, "a", { type: "running" });
      await jobs.update(s.identity, chat, "a", done, outcome);
    }
    await raw(s, async (_, count) => {
      expect(await count("event")).toBe(6);
    });
    await retention.eraseConversation(s.identity, "one");
    await raw(s, async (_, count) => {
      expect(await count("event")).toBe(3);
    });
    await retention.eraseActor(s.identity);
    await raw(s, async (_, count) => {
      expect(await count("event")).toBe(0);
      expect(await count("retired")).toBe(0);
    });
  });

  it("restores event records with their owner scope", async () => {
    const s = await storageFixture(driver);
    await s.storage.jobs.submit(s.identity, "chat", input("a"));
    await s.storage.jobs.update(s.identity, "chat", "a", done, outcome);
    const target = await storageFixture(driver);
    await restoreStorage(target.config, await backupStorage(s.config));
    await raw(target, async (_, count) => {
      expect(await count("event")).toBe(2);
    });
    expect(
      (await target.storage.jobs.load(s.identity, "chat", "a"))?.events,
    ).toHaveLength(2);
    await target.storage.retention.eraseConversation(s.identity, "chat");
    await raw(target, async (_, count) => {
      expect(await count("event")).toBe(0);
    });
  });
});
