import { describe, expect, it } from "vitest";
import { validElicitation } from "../src/core/action.js";
const action = (requestedSchema: unknown) => ({
  args: { message: "m", requestedSchema },
});
describe("validElicitation", () => {
  const schema = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  };
  it("checks the answer against the requested schema", () => {
    expect(validElicitation(action(schema), { name: "a" })).toBe(true);
    expect(validElicitation(action(schema), { name: 1 })).toBe(false);
    expect(validElicitation(action(schema), { name: "b" })).toBe(true);
  });

  it("rejects instead of throwing on a malformed request", () => {
    expect(validElicitation(action({ type: 5 }), {})).toBe(false);
    expect(validElicitation({ args: undefined }, {})).toBe(false);
    expect(validElicitation(action("nope"), {})).toBe(false);
  });
});
