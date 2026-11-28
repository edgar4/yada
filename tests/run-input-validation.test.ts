import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createFakeProvider, run } from "../src/index.js";
const base = {
  provider: createFakeProvider(() => ({
    content: "ok",
    toolCalls: [],
    finishReason: "stop",
  })),
  tools: [],
  identity: { actorId: "a", tenantId: "t" },
  input: "x",
  system: "s",
  signal: new AbortController().signal,
};
describe("run inputs", () => {
  it("fails a corrupt checkpoint as a corrupt record", async () => {
    expect(
      await run({
        ...base,
        checkpoint: { version: 1, messages: "nope" } as never,
      }),
    ).toEqual({ status: "failed", code: "corrupt_record" });
  });

  it("fails an output schema that has no JSON Schema form", async () => {
    expect(await run({ ...base, output: z.date() })).toEqual({
      status: "failed",
      code: "dependency_failed",
    });
  });
});
