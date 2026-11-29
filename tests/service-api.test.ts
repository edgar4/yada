import { expect, it, vi } from "vitest";
import { z } from "zod";
import { once } from "node:events";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { storageFixture } from "./helpers/storage.js";
import { createHandler } from "../src/service/http.js";
import { closeNodeServer, createNodeServer } from "../src/service/node.js";
import { createWorker } from "../src/service/worker.js";
import { createFakeProvider } from "../src/providers/fake.js";
import { readTool } from "../src/core/tool.js";
import { operationId } from "../src/storage/actions.js";
import { openDatabase } from "../src/storage/database.js";
import { recordStore } from "../src/storage/records.js";
import { conversationKey } from "../src/storage/conversations.js";

async function setup(extra: Partial<Parameters<typeof createHandler>[0]> = {}) {
  const s = await storageFixture("sqlite");
  const handler = createHandler({
    storage: s.storage,
    origins: ["https://host.example"],
    authenticate: () => Promise.resolve(s.identity),
    authorizeProfile: () => Promise.resolve(true),
    ...extra,
  });
  const call = (path: string, init: RequestInit = {}) =>
    handler(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...Object.fromEntries(new Headers(init.headers)),
        },
      }),
    );
  const submit = (id: string, conversation = "chat", input = "Hi") =>
    call(`/v1/conversations/${conversation}/runs`, {
      method: "POST",
      body: JSON.stringify({ id, input, profileId: "v1" }),
    });
  return { ...s, handler, call, submit };
}

it("serves health probes before auth and reports storage failures", async () => {
  const onError = vi.fn();
  const s = await setup({
    authenticate: () => Promise.resolve(undefined),
    onError,
  });
  expect((await s.call("/healthz")).status).toBe(200);
  expect((await s.call("/readyz")).status).toBe(200);
  await s.storage.close();
  expect((await s.call("/readyz")).status).toBe(503);
  expect(onError).toHaveBeenCalledOnce();
});

it("maps permanent client errors and exposes Retry-After", async () => {
  const onError = vi.fn();
  const s = await setup({ onError });
  const path = "/v1/conversations/chat/runs";
  expect(
    (
      await s.call(path, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      })
    ).status,
  ).toBe(415);
  expect((await s.call(path, { method: "POST" })).status).toBe(400);
  expect((await s.submit("a")).status).toBe(202);
  await s.storage.jobs.update(
    s.identity,
    "chat",
    "a",
    { type: "cancelled" },
    { status: "cancelled" },
  );
  await s.storage.retention.eraseConversation(s.identity, "chat");
  expect((await s.submit("b")).status).toBe(410);
  expect(onError).not.toHaveBeenCalled();
  const preflight = await s.call(path, {
    method: "OPTIONS",
    headers: { origin: "https://host.example" },
  });
  expect(preflight.headers.get("access-control-expose-headers")).toBe(
    "Retry-After",
  );
});

it("does not burn quota on conflicts", async () => {
  const s = await setup({
    quota: { requests: { limit: 2, windowMs: 60_000 } },
  });
  expect((await s.submit("a")).status).toBe(202);
  expect((await s.submit("b")).status).toBe(409);
  expect((await s.submit("b")).status).toBe(409);
  expect((await s.submit("a")).status).toBe(202);
  await s.storage.jobs.update(
    s.identity,
    "chat",
    "a",
    { type: "cancelled" },
    { status: "cancelled" },
  );
  expect((await s.submit("b")).status).toBe(202);
  expect((await s.submit("c", "other")).status).toBe(429);
});

it("limits requests and concurrent streams per actor", async () => {
  const s = await setup({
    limits: { requestsPerMinute: 4, streamsPerActor: 1 },
  });
  expect((await s.submit("a")).status).toBe(202);
  const stream = await s.call("/v1/conversations/chat/runs/a/events");
  expect(stream.status).toBe(200);
  const second = await s.call("/v1/conversations/chat/runs/a/events");
  expect(second.status).toBe(429);
  expect(second.headers.get("retry-after")).toBe("1");
  await stream.body?.cancel();
  const third = await s.call("/v1/conversations/chat/runs/a/events");
  expect(third.status).toBe(200);
  await third.body?.cancel();
  expect((await s.call("/v1/conversations/chat/runs/a")).status).toBe(429);
});

it("shares request and stream limits across instances", async () => {
  const s = await setup({
    limits: { requestsPerMinute: 3, streamsPerActor: 1 },
  });
  const other = createHandler({
    storage: s.storage,
    origins: [],
    authenticate: () => Promise.resolve(s.identity),
    authorizeProfile: () => Promise.resolve(true),
    limits: { requestsPerMinute: 3, streamsPerActor: 1 },
  });
  const get = (path: string) => other(new Request(`http://localhost${path}`));
  expect((await s.submit("a")).status).toBe(202);
  const stream = await s.call("/v1/conversations/chat/runs/a/events");
  expect(stream.status).toBe(200);
  const refused = await get("/v1/conversations/chat/runs/a/events");
  expect(refused.status).toBe(429);
  await stream.body?.cancel();
  const remove = (
    call: (path: string, init: RequestInit) => Promise<Response>,
  ) => call("/v1/conversations/none", { method: "DELETE" });
  const other_ = (path: string, init: RequestInit) =>
    other(new Request(`http://localhost${path}`, init));
  expect((await remove(other_)).status).toBe(404);
  expect((await remove(other_)).status).toBe(404);
  expect((await remove(s.call)).status).toBe(429);
});

it("fails open and reports when the shared counters fail", async () => {
  const onError = vi.fn();
  const s = await setup({ onError });
  vi.spyOn(s.storage.quota, "consume").mockRejectedValue(new Error("down"));
  vi.spyOn(s.storage.quota, "lease").mockRejectedValue(new Error("down"));
  expect((await s.submit("a")).status).toBe(202);
  expect((await s.call("/v1/conversations")).status).toBe(200);
  const stream = await s.call("/v1/conversations/chat/runs/a/events");
  expect(stream.status).toBe(200);
  await stream.body?.cancel();
  expect(onError).toHaveBeenCalled();
});

it("lists, reads and erases conversations including remembered grants", async () => {
  const s = await setup();
  for (const name of ["one", "two", "three"]) {
    await s.submit("r", name, `Hello ${name}`);
    await s.storage.jobs.update(
      s.identity,
      name,
      "r",
      { type: "completed", text: "Done" },
      { status: "completed", text: "Done" },
    );
  }
  await s.submit("f", "failed");
  await s.storage.jobs.update(
    s.identity,
    "failed",
    "f",
    { type: "failed", code: "timeout" },
    { status: "failed", code: "timeout" },
  );
  const stranger = createHandler({
    storage: s.storage,
    origins: [],
    authenticate: () => Promise.resolve({ ...s.identity, actorId: "stranger" }),
    authorizeProfile: () => Promise.resolve(true),
  });
  const first = (await (await s.call("/v1/conversations?limit=3")).json()) as {
    conversations: { id: string }[];
    next: string;
  };
  expect(first.conversations).toHaveLength(3);
  const rest = (await (
    await s.call(`/v1/conversations?after=${first.next}`)
  ).json()) as { conversations: { id: string }[]; next?: string };
  const ids = [...first.conversations, ...rest.conversations]
    .map((item) => item.id)
    .sort();
  expect(ids).toEqual(["failed", "one", "three", "two"]);
  expect(rest.next).toBeUndefined();
  const theirs = await stranger(
    new Request("http://localhost/v1/conversations"),
  );
  expect(await theirs.json()).toEqual({ conversations: [] });
  expect(await (await s.call("/v1/conversations/one")).json()).toEqual({
    id: "one",
    messages: [
      { role: "user", content: "Hello one" },
      { role: "assistant", content: "Done" },
    ],
  });
  expect(
    (
      (await (await s.call("/v1/conversations/failed")).json()) as {
        messages: unknown;
      }
    ).messages,
  ).toEqual([
    { role: "user", content: "Hi" },
    { role: "failure", code: "timeout" },
  ]);
  expect((await s.call("/v1/conversations/missing")).status).toBe(404);
  const action = {
    id: operationId(s.identity, JSON.stringify(["one", "r"]), "c1"),
    runId: JSON.stringify(["one", "r"]),
    callId: "c1",
    tool: "t",
    toolVersion: "1",
    args: {},
    preview: "p",
    version: "1",
    expiresAt: Date.now() + 60_000,
    status: "pending" as const,
  };
  await s.storage.actions.propose(s.identity, action);
  const decided = await s.storage.actions.decide(s.identity, action.id, true);
  await s.storage.actions.remember(s.identity, decided, "conversation");
  const remembered = (conversation: string) =>
    s.storage.actions.remembered(
      s.identity,
      JSON.stringify([conversation, "x"]),
      "t",
      "1",
      {},
    );
  expect(await remembered("one")).toBe(true);
  expect(
    (await s.call("/v1/conversations/one", { method: "DELETE" })).status,
  ).toBe(204);
  expect(await remembered("one")).toBe(false);
  expect((await s.call("/v1/conversations/one")).status).toBe(404);
  await s.submit("busy");
  expect(
    (await s.call("/v1/conversations/chat", { method: "DELETE" })).status,
  ).toBe(409);
});

it("resumes a decided approval when the client only polls", async () => {
  const s = await setup();
  await s.submit("a");
  const id = operationId(s.identity, JSON.stringify(["chat", "a"]), "c1");
  await s.storage.actions.propose(s.identity, {
    id,
    runId: JSON.stringify(["chat", "a"]),
    callId: "c1",
    tool: "t",
    toolVersion: "1",
    args: {},
    preview: "p",
    version: "1",
    expiresAt: Date.now() + 60_000,
    status: "pending",
  });
  await s.storage.jobs.update(s.identity, "chat", "a", {
    type: "awaiting_approval",
    approvalId: id,
  });
  await s.storage.actions.decide(s.identity, id, true);
  await s.call("/v1/conversations/chat/runs/a");
  expect((await s.storage.jobs.load(s.identity, "chat", "a"))?.status).toBe(
    "queued",
  );
});

it("posts signed webhooks for terminal and approval events without blocking", async () => {
  const s = await setup();
  const received: {
    body: string;
    signature: string | undefined;
    timestamp: string | undefined;
  }[] = [];
  const sink = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      received.push({
        body,
        signature: req.headers["x-yada-signature"] as string | undefined,
        timestamp: req.headers["x-yada-timestamp"] as string | undefined,
      });
      res.end();
    });
  });
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const address = sink.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const secret = "s".repeat(32);
  const worker = createWorker({
    storage: s.storage,
    profiles: {
      v1: {
        provider: createFakeProvider(() => ({
          content: "Hi",
          toolCalls: [],
          finishReason: "stop",
        })),
        tools: [],
        system: "Help",
      },
    },
    webhooks: { url: `http://127.0.0.1:${String(address.port)}/hook`, secret },
  });
  try {
    await s.submit("a");
    await worker.tick();
    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    });
    const [hook] = received;
    expect(JSON.parse(hook?.body ?? "")).toEqual({
      type: "completed",
      conversationId: "chat",
      runId: "a",
      status: "completed",
    });
    expect(Math.abs(Number(hook?.timestamp) - Date.now() / 1000)).toBeLessThan(
      60,
    );
    expect(hook?.signature).toBe(
      `sha256=${createHmac("sha256", secret)
        .update(`${hook?.timestamp ?? ""}.${hook?.body ?? ""}`)
        .digest("hex")}`,
    );
  } finally {
    await worker.stop();
    await closeNodeServer(sink, 0);
  }
});

it("notifies and accrues cost only for the update that finalizes a run", async () => {
  const s = await setup();
  const hooks: string[] = [];
  const sink = createServer((req, res) => {
    hooks.push(req.url ?? "");
    res.end();
  });
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  const address = sink.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const settle = vi.spyOn(s.storage.quota, "settle");
  const worker = createWorker({
    storage: s.storage,
    quota: { costMicros: { limit: 1000, windowMs: 60_000 } },
    profiles: {
      v1: {
        provider: createFakeProvider(async () => {
          await s.storage.jobs.update(
            s.identity,
            "chat",
            "a",
            { type: "cancelled" },
            { status: "cancelled" },
          );
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            content: "Hi",
            toolCalls: [],
            finishReason: "stop" as const,
            usage: { inputTokens: 1000, outputTokens: 0 },
          };
        }),
        tools: [],
        system: "Help",
        limits: { pricing: { inputMicrosPer1k: 100, outputMicrosPer1k: 0 } },
      },
    },
    webhooks: {
      url: `http://127.0.0.1:${String(address.port)}/hook`,
      secret: "s".repeat(32),
    },
  });
  try {
    await s.submit("a");
    await worker.tick();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await s.storage.jobs.load(s.identity, "chat", "a"))?.status).toBe(
      "cancelled",
    );
    expect(hooks).toHaveLength(0);
    expect(settle).not.toHaveBeenCalled();
  } finally {
    await worker.stop();
    await closeNodeServer(sink, 0);
  }
});

it("rejects unsafe list cursors and maps only size limits to 413", async () => {
  const onError = vi.fn();
  const s = await setup({ onError });
  for (const after of ["99999999999999999999999:x", "abc", "1e21:x"])
    expect((await s.call(`/v1/conversations?after=${after}`)).status).toBe(400);
  expect((await s.call("/v1/conversations?after=1:x")).status).toBe(200);
  const unexpected = await setup({
    onError,
    authorizeProfile: () => Promise.reject(new RangeError("Invalid array")),
  });
  expect((await unexpected.submit("a")).status).toBe(503);
  expect(onError).toHaveBeenCalledOnce();
});

it("sweeps expired rate windows at most once a minute and releases streams on abort", async () => {
  let actor = 0;
  const s = await setup({
    authenticate: () =>
      Promise.resolve({ tenantId: "t", actorId: String(actor++) }),
    limits: { streamsPerActor: 1 },
  });
  const ping = () => s.call("/v1/nothing");
  for (let index = 0; index < 10_100; index++) await ping();
  const original = Map.prototype[Symbol.iterator];
  let sweeps = 0;
  Map.prototype[Symbol.iterator] = function (this: Map<unknown, unknown>) {
    if (this.size > 10_000) sweeps++;
    return original.call(this);
  };
  try {
    for (let index = 0; index < 20; index++) await ping();
    expect(sweeps).toBeLessThanOrEqual(1);
  } finally {
    Map.prototype[Symbol.iterator] = original;
  }

  const fixed = await setup({ limits: { streamsPerActor: 1 } });
  await fixed.submit("a");
  const cleared = vi.spyOn(globalThis, "clearInterval");
  try {
    const controller = new AbortController();
    const open = (signal?: AbortSignal) =>
      fixed.handler(
        new Request("http://localhost/v1/conversations/chat/runs/a/events", {
          ...(signal ? { signal } : {}),
        }),
      );
    const unread = await open(controller.signal);
    expect(unread.status).toBe(200);
    expect((await open()).status).toBe(429);
    controller.abort();
    expect(cleared).toHaveBeenCalled();
    const reopened = await open();
    expect(reopened.status).toBe(200);
    await reopened.body?.cancel();
  } finally {
    cleared.mockRestore();
  }
});

it("backs off event stream polling while a run is idle", async () => {
  const s = await setup();
  await s.submit("a");
  const load = vi.spyOn(s.storage.jobs, "load");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const response = await s.call("/v1/conversations/chat/runs/a/events");
  const reader = response.body?.getReader();
  try {
    await reader?.read();
    load.mockClear();
    const next = reader?.read();
    await vi.advanceTimersByTimeAsync(1500);
    expect(load.mock.calls.length).toBeLessThan(8);
    await s.storage.jobs.update(s.identity, "chat", "a", { type: "running" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await next)?.done).toBe(false);
  } finally {
    vi.useRealTimers();
    await reader?.cancel();
  }
});

it("applies node server defaults and drains on close", async () => {
  const onError = vi.fn();
  const server = createNodeServer(() => Promise.reject(new Error("boom")), {
    maxConnections: 5,
    onError,
  });
  expect(server.maxConnections).toBe(5);
  expect(server.requestTimeout).toBe(30_000);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  expect(
    (await fetch(`http://127.0.0.1:${String(address.port)}/`)).status,
  ).toBe(503);
  expect(onError).toHaveBeenCalledOnce();
  await closeNodeServer(server);
  expect(server.listening).toBe(false);
});

it("applies the per-actor request limit to submissions", async () => {
  const s = await setup({ limits: { requestsPerMinute: 2 } });
  expect((await s.submit("a")).status).toBe(202);
  expect((await s.submit("a")).status).toBe(202);
  expect((await s.submit("a")).status).toBe(429);
});

it("maps stored-data parse errors to 503 and unknown deletes to 404 without a tombstone", async () => {
  const onError = vi.fn();
  const s = await setup({ onError });
  expect(
    (await s.call("/v1/conversations/ghost", { method: "DELETE" })).status,
  ).toBe(404);
  expect(
    (await s.storage.conversations.inspect(s.identity, "ghost")).exists,
  ).toBe(false);
  expect((await s.call("/v1/conversations?limit=0")).status).toBe(400);
  const db = await openDatabase(s.config);
  await recordStore(db, s.config.encryptionKey).write(
    conversationKey(s.identity, "bad"),
    { messages: "nope" },
    0,
  );
  await db.destroy();
  expect((await s.call("/v1/conversations/bad")).status).toBe(503);
  expect(onError).toHaveBeenCalledOnce();
});

it("answers 409 when deleting a conversation with unfinished actions or runs", async () => {
  const s = await setup();
  expect((await s.submit("a")).status).toBe(202);
  await s.storage.jobs.update(s.identity, "chat", "a", { type: "running" });
  await expect(
    s.storage.retention.eraseConversation(s.identity, "chat"),
  ).rejects.toMatchObject({ status: 409 });
});

type Page = { conversations: { id: string }[]; next?: string };
it("lists conversations most recently updated first", async () => {
  const s = await setup();
  for (const id of ["x", "y", "z"]) {
    expect((await s.submit("r", id)).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const first = (await (
    await s.call("/v1/conversations?limit=2")
  ).json()) as Page;
  expect(first.conversations.map((item: { id: string }) => item.id)).toEqual([
    "z",
    "y",
  ]);
  const rest = (await (
    await s.call(`/v1/conversations?limit=2&after=${first.next ?? ""}`)
  ).json()) as Page;
  expect(rest.conversations.map((item: { id: string }) => item.id)).toEqual([
    "x",
  ]);
});

it("reports not ready when the schema is behind", async () => {
  const s = await setup();
  const db = await openDatabase(s.config, { migrate: false });
  await db.schema.alterTable("yada_records", (table) => {
    table.dropIndex(["scope", "updated_at", "id"]);
    table.dropColumn("updated_at");
  });
  await db.destroy();
  expect((await s.call("/readyz")).status).toBe(503);
});

it("returns cited sources with the answer and conversation history", async () => {
  const s = await setup();
  const meta = (sources: unknown) => ({
    provider: "fake",
    data: { sources },
  });
  const a = { url: "https://a.example/", title: "A" };
  const b = { url: "https://b.example/", title: "B" };
  const worker = createWorker({
    storage: s.storage,
    profiles: {
      v1: {
        provider: createFakeProvider((_request, round) =>
          round === 1
            ? {
                content: "",
                toolCalls: [{ id: "c1", name: "lookup", args: {} }],
                finishReason: "tool_calls",
                providerMetadata: meta([a]),
              }
            : {
                content: "Answer",
                toolCalls: [],
                finishReason: "stop",
                providerMetadata: meta([
                  a,
                  b,
                  { url: "javascript:alert(1)", title: "x" },
                ]),
              },
        ),
        tools: [
          readTool({
            name: "lookup",
            description: "d",
            input: z.strictObject({}),
            authorize: () => Promise.resolve(true),
            execute: () => Promise.resolve("ok"),
          }),
        ],
        system: "Help",
      },
    },
  });
  await s.submit("a");
  await worker.tick();
  const job = await s.storage.jobs.load(s.identity, "chat", "a");
  expect(job?.events.at(-1)).toMatchObject({
    type: "completed",
    sources: [a, b],
  });
  const conversation = (await (
    await s.call("/v1/conversations/chat")
  ).json()) as { messages: unknown[] };
  expect(conversation.messages).toEqual([
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Answer", sources: [a, b] },
  ]);
});

it("keeps sources cited before a steering message with the final answer", async () => {
  const s = await setup();
  const a = { url: "https://a.example/", title: "A" };
  const b = { url: "https://b.example/", title: "B" };
  const meta = (source: typeof a) => ({
    provider: "fake",
    data: { sources: [source] },
  });
  await s.storage.conversations.save(
    s.identity,
    "chat",
    [
      { role: "user", content: "Hi" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "lookup", args: {} }],
        providerMetadata: meta(a),
      },
      { role: "tool", toolCallId: "c1", name: "lookup", content: "ok" },
      { role: "user", content: "Also check B" },
      {
        role: "assistant",
        content: "Answer",
        toolCalls: [],
        providerMetadata: meta(b),
      },
      { role: "user", content: "Thanks" },
      { role: "assistant", content: "Welcome", toolCalls: [] },
    ],
    0,
  );
  const conversation = (await (
    await s.call("/v1/conversations/chat")
  ).json()) as { messages: unknown[] };
  expect(conversation.messages).toEqual([
    { role: "user", content: "Hi" },
    { role: "user", content: "Also check B" },
    { role: "assistant", content: "Answer", sources: [a, b] },
    { role: "user", content: "Thanks" },
    { role: "assistant", content: "Welcome" },
  ]);
});
