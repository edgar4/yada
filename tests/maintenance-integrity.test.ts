import { describe, expect, it } from "vitest";
import { drivers, storageFixture } from "./helpers/storage.js";
import { openDatabase } from "../src/storage/database.js";
import {
  backupStorage,
  restoreStorage,
  streamBackup,
} from "../src/storage/maintenance.js";

const stamps = async (config: Parameters<typeof openDatabase>[0]) => {
  const db = await openDatabase(config);
  try {
    const rows: { id: string; updated_at: unknown }[] = await db("yada_records")
      .where({ kind: "conversation" })
      .orderBy("id")
      .select("id", "updated_at");
    return rows.map((row) => [row.id, Number(row.updated_at)] as const);
  } finally {
    await db.destroy();
  }
};

describe.each(drivers)("maintenance integrity on %s", (driver) => {
  it("backs up a consistent snapshot while the database changes", async () => {
    const s = await storageFixture(driver);
    for (let index = 0; index < 250; index++)
      await s.storage.conversations.save(
        s.identity,
        `chat-${String(index)}`,
        [{ role: "user", content: "hi" }],
        0,
      );
    const ids: string[] = [];
    let last = "";
    for await (const batch of streamBackup(s.config)) {
      ids.push(...batch.map((row) => row.id));
      if (ids.length === batch.length) {
        last = batch.at(-1)?.id ?? "";
        const db = await openDatabase(s.config);
        try {
          await db("yada_records").where("id", ">", last).delete();
        } finally {
          await db.destroy();
        }
      }
    }
    expect(ids).toHaveLength(250);
  });

  it("restores with the original update times", async () => {
    const s = await storageFixture(driver);
    for (let index = 0; index < 3; index++)
      await s.storage.conversations.save(
        s.identity,
        `chat-${String(index)}`,
        [{ role: "user", content: "hi" }],
        0,
      );
    const target = await storageFixture(driver);
    const before = await stamps(s.config);
    expect(before.every(([, at]) => at > 0)).toBe(true);
    await restoreStorage(target.config, await backupStorage(s.config));
    expect(await stamps(target.config)).toEqual(before);
  });
});
