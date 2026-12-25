import { once } from "node:events";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createNodeServer, createStorage } from "@edgaralochi/yada";
import { createStarterApp } from "./app.js";
import { starterConfigFromEnv } from "./config.js";

const config = starterConfigFromEnv(process.env);
if (config.storage.driver === "sqlite")
  await mkdir(dirname(config.storage.filename ?? "yada.sqlite"), {
    recursive: true,
    mode: 0o700,
  });
const storage = await createStorage(config.storage);
try {
  const asset = (url: string) =>
    readFile(new URL(url, import.meta.url), "utf8");
  const app = await createStarterApp({
    config,
    storage,
    assets: {
      "/": await asset("public/index.html"),
      "/assets/client.js": await asset("public/client.js"),
      "/assets/style.css": await asset("public/style.css"),
      "/assets/widget.js": await asset(
        import.meta.resolve("@edgaralochi/yada/widget.js"),
      ),
    },
  });
  for (const warning of app.warnings) console.warn(warning);
  const server = createNodeServer((request) => app.handle(request));
  server.prependListener("request", (incoming) => {
    const peer = incoming.socket.remoteAddress ?? "";
    const forwarded = incoming.headers["x-forwarded-for"]
      ?.toString()
      .split(",")
      .at(-1)
      ?.trim();
    incoming.headers["x-yada-client-ip"] =
      forwarded && /^(::1|127\.|::ffff:127\.)/.test(peer) ? forwarded : peer;
  });
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
      server.closeAllConnections();
      const results = await Promise.allSettled([closed, app.close()]);
      await storage.close();
      if (results.some((result) => result.status === "rejected"))
        throw new Error("Starter shutdown failed");
    })());
  try {
    server.listen(config.port, "127.0.0.1");
    await once(server, "listening");
    app.worker.start();
    console.log(`Yada starter: ${config.origin}`);
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.once(signal, () => {
        void stop().catch(() => {
          process.exitCode = 1;
        });
      });
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
} catch (error) {
  await storage.close();
  throw error;
}
