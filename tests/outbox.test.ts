import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drivers, storageFixture } from "./helpers/storage.js";
import { recordStore } from "../src/storage/records.js";
import { openDatabase } from "../src/storage/database.js";
import { backupStorage, restoreStorage } from "../src/storage/maintenance.js";
import { createWorker } from "../src/service/worker.js";
import { quotaScopeKey, type QuotaOptions } from "../src/service/quota.js";
import { createFakeProvider } from "../src/providers/fake.js";
const quota: QuotaOptions = { costMicros: { limit: 150, windowMs: 60_000 } };
const webhooks = { url: "https://hooks.test/yada", secret: "s".repeat(16) };
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(new Response(null)));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
type Fixture = Awaited<ReturnType<typeof storageFixture>>;
const profiles = {
  v1: {
    provider: createFakeProvider(() => ({
      content: "Hello",
      toolCalls: [],
      finishReason: "stop",
      usage: { inputTokens: 1000, outputTokens: 0 },
    })),
    tools: [],
    system: "Help",
    limits: { pricing: { inputMicrosPer1k: 100, outputMicrosPer1k: 0 } },
  },
};
const worker = (storage: Fixture["storage"], drains = true) =>
  createWorker({
    storage: drains
      ? storage
      : {
          ...storage,
          outbox: {
            ...storage.outbox,
            claim: () => Promise.resolve(undefined),
          },
        },
    quota,
    webhooks,
    profiles,
  });
const finished = async (s: Fixture, conversation = "c1") => {
  await s.storage.jobs.submit(s.identity, conversation, {
    id: "r1",
    profileId: "v1",
    input: "Hi",
  });
  await worker(s.storage, false).tick();
};
const charged = async (s: Fixture) => {
  const db = await openDatabase(s.config);
  try {
    const record = await recordStore(db, s.config.encryptionKey).read(
      quotaScopeKey(s.identity, quota),
    );
    return (record?.value as { cost?: { used: number } } | undefined)?.cost
      ?.used;
  } finally {
    await db.destroy();
  }
};
const bodies = () =>
  fetchMock.mock.calls.map(([, init]) => ({
    body: init?.body as string,
    headers: init?.headers as Record<string, string>,
  }));
describe.each(drivers)("run outbox on %s", (driver) => {
  it("accrues and delivers after a crash before processing", async () => {
    const s = await storageFixture(driver);
    await finished(s);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await charged(s)).toBeUndefined();
    const restarted = await s.reopen();
    await worker(restarted).tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [call] = bodies();
    expect(JSON.parse(call?.body ?? "")).toEqual({
      type: "completed",
      conversationId: "c1",
      runId: "r1",
      status: "completed",
    });
    expect(call?.headers["x-yada-delivery"]).toMatch(/^[a-f0-9]{64}$/);
    await worker(restarted).tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await charged(s)).toBe(100);
  });

  it("charges and delivers once under concurrent finalization", async () => {
    const s = await storageFixture(driver);
    await finished(s);
    await s.storage.jobs.submit(s.identity, "c2", {
      id: "r2",
      profileId: "v1",
      input: "Hi",
    });
    const done = () =>
      s.storage.jobs.update(
        s.identity,
        "c2",
        "r2",
        { type: "completed", text: "x" },
        { status: "completed", text: "x" },
      );
    await Promise.all([done(), done()]);
    await Promise.all([
      worker(s.storage).tick(),
      worker(s.storage).tick(),
      worker(s.storage).tick(),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await charged(s)).toBe(100);
    expect(await s.storage.outbox.claim(Date.now() + 10 ** 9, 1000)).toBe(
      undefined,
    );
  });

  it("retries with backoff and gives up", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response(null, { status: 503 })),
    );
    const s = await storageFixture(driver);
    await finished(s);
    const traces: unknown[] = [];
    const w = createWorker({
      storage: s.storage,
      quota,
      webhooks,
      profiles,
      trace: (event) => void traces.push(event),
    });
    await w.tick();
    await w.tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (let attempt = 1; attempt < 10; attempt++) {
      vi.setSystemTime(Date.now() + 2 ** attempt * 1000);
      await w.tick();
      expect(fetchMock).toHaveBeenCalledTimes(attempt + 1);
    }
    vi.setSystemTime(Date.now() + 3_600_000);
    await w.tick();
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(
      new Set(bodies().map((call) => call.headers["x-yada-delivery"])).size,
    ).toBe(1);
    expect(await charged(s)).toBe(100);
    expect(traces).toContainEqual(
      expect.objectContaining({ event: "webhook_failed", attempt: 10 }),
    );
  });

  it("skips undecryptable entries", async () => {
    const s = await storageFixture(driver);
    await finished(s);
    const db = await openDatabase(s.config);
    try {
      await db("yada_records")
        .where({ kind: "outbox" })
        .update({ value: "v2.bad.x.y.z" });
    } finally {
      await db.destroy();
    }
    await finished(s, "c2");
    await worker(s.storage).tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("erases and backs up outbox entries", async () => {
    const s = await storageFixture(driver);
    await finished(s);
    const target = await storageFixture(driver);
    await restoreStorage(target.config, await backupStorage(s.config));
    const db = await openDatabase(target.config);
    try {
      const rows: { scope: string | null }[] = await db("yada_records")
        .where({ kind: "outbox" })
        .select("scope");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.scope).toBeTruthy();
    } finally {
      await db.destroy();
    }
    const restored = await target.reopen();
    await restored.retention.eraseConversation(s.identity, "c1");
    expect(await restored.outbox.claim(Date.now(), 1000)).toBeUndefined();
    await s.storage.retention.eraseConversation(s.identity, "c1");
    expect(await s.storage.outbox.claim(Date.now(), 1000)).toBeUndefined();
  });
});
