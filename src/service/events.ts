import type { Identity } from "../core/contracts.js";
import type { Screenshot } from "../core/computer.js";
import type { RunEvent } from "./contracts.js";
export interface EventBus {
  publish(key: string, event: RunEvent): void;
  subscribe(key: string, listener: (event: RunEvent) => void): () => void;
}
export const eventKey = (
  identity: Identity,
  conversationId: string,
  runId: string,
) =>
  JSON.stringify([identity.tenantId, identity.actorId, conversationId, runId]);
export function createEventBus(): EventBus {
  const listeners = new Map<string, Set<(event: RunEvent) => void>>();
  return {
    publish(key, event) {
      for (const listener of listeners.get(key) ?? []) listener(event);
    },
    subscribe(key, listener) {
      const set = listeners.get(key) ?? new Set();
      listeners.set(key, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(key);
      };
    },
  };
}
export interface ScreenStore {
  set(key: string, image: Screenshot): void;
  get(key: string): Screenshot | undefined;
  delete(key: string): void;
}
export function createScreenStore(max = 256): ScreenStore {
  const screens = new Map<string, Screenshot>();
  return {
    set(key, image) {
      screens.delete(key);
      screens.set(key, image);
      for (const oldest of screens.keys()) {
        if (screens.size <= max) break;
        screens.delete(oldest);
      }
    },
    get: (key) => screens.get(key),
    delete: (key) => {
      screens.delete(key);
    },
  };
}
