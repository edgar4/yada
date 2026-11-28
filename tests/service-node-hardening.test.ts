import { expect, it, vi } from "vitest";
import { once } from "node:events";
import { request } from "node:http";
import { createNodeServer } from "../src/service/node.js";

it("survives forbidden Fetch methods and synchronous handler failures", async () => {
  const handler = vi.fn((request: Request) => {
    if (request.url.endsWith("/error"))
      throw new Error("private-handler-detail");
    return Promise.resolve(new Response("healthy"));
  });
  const server = createNodeServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const origin = `http://127.0.0.1:${String(address.port)}`;
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const trace = request(origin, { method: "TRACE" }, (response) => {
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode);
        });
      });
      trace.on("error", reject);
      trace.end();
    });
    expect(status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
    const failure = await fetch(`${origin}/error`);
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain("private");
    expect(await (await fetch(origin)).text()).toBe("healthy");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

it("keeps every Set-Cookie header, only the request path, and no leaked listeners", async () => {
  const urls: string[] = [];
  const responses: import("node:http").ServerResponse[] = [];
  const chunk = new Uint8Array(1 << 20);
  let sent = 0;
  let listeners = 0;
  const server = createNodeServer((request) => {
    urls.push(request.url);
    const big = request.url.endsWith("/big");
    const headers = new Headers();
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    return Promise.resolve(
      new Response(
        big
          ? new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(chunk);
                listeners = Math.max(
                  listeners,
                  responses.at(-1)?.listenerCount("close") ?? 0,
                );
                if (++sent >= 20) controller.close();
              },
            })
          : "ok",
        { headers },
      ),
    );
  });
  server.on("request", (_incoming, outgoing) => {
    responses.push(outgoing);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing address");
  const get = (path: string) =>
    new Promise<string[] | undefined>((resolve, reject) => {
      const outgoing = request(
        { host: "127.0.0.1", port: address.port, path },
        (response) => {
          response.on("data", () => {
            response.pause();
            setTimeout(() => response.resume(), 5);
          });
          response.on("end", () => {
            resolve(response.headers["set-cookie"]);
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  try {
    expect(await get("/small")).toEqual(["a=1", "b=2"]);
    await get("http://evil.example/absolute");
    await get("//evil.example/scheme-relative");
    expect(urls.slice(1, 3)).toEqual([
      "http://localhost/",
      "http://localhost//evil.example/scheme-relative",
    ]);
    const baseline = responses[0]?.listenerCount("close") ?? 0;
    await get("/big");
    expect(listeners).toBeLessThanOrEqual(baseline + 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});
