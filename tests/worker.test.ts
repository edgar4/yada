import { expect, it, vi } from "vitest";
import { storageFixture } from "./helpers/storage.js";
import { createWorker } from "../src/service/worker.js";
import { createFakeProvider } from "../src/providers/fake.js";

it.each(["throw", "reject"])(
  "isolates telemetry callbacks that %s",
  async (failure) => {
    const s = await storageFixture("sqlite");
    await s.storage.jobs.submit(s.identity, "chat", {
      id: "one",
      profileId: "v1",
      input: "Hello",
    });
    const trace = vi.fn(() => {
      if (failure === "throw") throw new Error("Telemetry offline");
      return Promise.reject(new Error("Telemetry offline"));
    });
    const worker = createWorker({
      storage: s.storage,
      trace,
      profiles: {
        v1: {
          provider: createFakeProvider(() => ({
            content: "Done",
            toolCalls: [],
            finishReason: "stop",
          })),
          tools: [],
          system: "Help",
        },
      },
    });
    try {
      await worker.tick();
      expect(
        (await s.storage.jobs.load(s.identity, "chat", "one"))?.status,
      ).toBe("completed");
      expect(trace).toHaveBeenCalledOnce();
    } finally {
      await worker.stop();
    }
  },
);

it("does not execute inherited agent profiles", async () => {
  const s = await storageFixture("sqlite");
  await s.storage.jobs.submit(s.identity, "chat", {
    id: "one",
    profileId: "v1",
    input: "Hello",
  });
  const provider = createFakeProvider(() => ({
    content: "Done",
    toolCalls: [],
    finishReason: "stop",
  }));
  const profiles = {};
  Object.setPrototypeOf(profiles, {
    v1: { provider, tools: [], system: "Help" },
  });
  const worker = createWorker({ storage: s.storage, profiles });
  try {
    await worker.tick();
    expect(provider.requests).toHaveLength(0);
    expect((await s.storage.jobs.load(s.identity, "chat", "one"))?.status).toBe(
      "queued",
    );
  } finally {
    await worker.stop();
  }
});

it("reports rounds, tool calls and usage in the trace", async () => {
  const s = await storageFixture("sqlite");
  await s.storage.jobs.submit(s.identity, "chat", {
    id: "one",
    profileId: "v1",
    input: "Hello",
  });
  const trace = vi.fn();
  const worker = createWorker({
    storage: s.storage,
    trace,
    profiles: {
      v1: {
        provider: createFakeProvider(() => ({
          content: "Done",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 4, outputTokens: 2 },
        })),
        tools: [],
        system: "Help",
      },
    },
  });
  try {
    await worker.tick();
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "run_finished",
        status: "completed",
        rounds: 1,
        toolCalls: 0,
        inputTokens: 4,
        outputTokens: 2,
      }),
    );
  } finally {
    await worker.stop();
  }
});

it("stops within a grace period when a run ignores shutdown", async () => {
  const s = await storageFixture("sqlite");
  await s.storage.jobs.submit(s.identity, "chat", {
    id: "one",
    profileId: "v1",
    input: "Hello",
  });
  const entered = vi.fn();
  const worker = createWorker({
    storage: s.storage,
    profiles: {
      v1: {
        provider: () => {
          entered();
          return new Promise<never>(() => {});
        },
        tools: [],
        system: "Help",
      },
    },
  });
  void worker.tick();
  await vi.waitFor(() => {
    expect(entered).toHaveBeenCalled();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const stopped = worker.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    await stopped;
  } finally {
    vi.useRealTimers();
  }
});

it("rechecks an awaiting approval at most once per interval", async () => {
  const s = await storageFixture("sqlite");
  const runId = JSON.stringify(["chat", "one"]);
  await s.storage.jobs.submit(s.identity, "chat", {
    id: "one",
    profileId: "v1",
    input: "Hello",
  });
  await s.storage.actions.propose(s.identity, {
    id: "approval",
    runId,
    callId: "call",
    tool: "rename",
    toolVersion: "1",
    args: {},
    preview: "Rename",
    version: "1",
    expiresAt: Date.now() + 600_000,
    status: "pending",
  });
  await s.storage.jobs.update(s.identity, "chat", "one", {
    type: "awaiting_approval",
    approvalId: "approval",
    expiresAt: Date.now() + 600_000,
  });
  const load = vi.spyOn(s.storage.actions, "load");
  const worker = createWorker({
    storage: s.storage,
    profiles: {
      v1: {
        provider: createFakeProvider(() => ({
          content: "Done",
          toolCalls: [],
          finishReason: "stop",
        })),
        tools: [],
        system: "Help",
      },
    },
  });
  try {
    for (let index = 0; index < 5; index++) await worker.tick();
    expect(load).toHaveBeenCalledTimes(1);
  } finally {
    await worker.stop();
  }
});

it("resolves profile tools for each run", async () => {
  const s = await storageFixture("sqlite");
  await s.storage.jobs.submit(s.identity, "chat", {
    id: "one",
    profileId: "v1",
    input: "Hello",
  });
  const provider = createFakeProvider(() => ({
    content: "Done",
    toolCalls: [],
    finishReason: "stop",
  }));
  const tools = vi.fn(() => Promise.resolve([]));
  const worker = createWorker({
    storage: s.storage,
    profiles: { v1: { provider, tools, system: "Help" } },
  });
  try {
    await worker.tick();
    expect(tools).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "chat", runId: "one" }),
    );
    expect((await s.storage.jobs.load(s.identity, "chat", "one"))?.status).toBe(
      "completed",
    );
  } finally {
    await worker.stop();
  }
});
