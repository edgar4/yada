import { afterEach, vi } from "vitest";
import type { ProviderResult } from "../../src/index.js";
export const identity = { actorId: "a", tenantId: "t" };
export const say = (content: string): ProviderResult => ({
  content,
  toolCalls: [],
  finishReason: "stop",
});
export const call = (
  name: string,
  args: unknown,
  id = "c1",
): ProviderResult => ({
  content: "",
  toolCalls: [{ id, name, args }],
  finishReason: "tool_calls",
});
export function gate() {
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}
afterEach(() => {
  vi.useRealTimers();
});
export const expireLeases = (ms: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
};
