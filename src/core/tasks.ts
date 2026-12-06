import { Suspended } from "./action.js";
import type { Content } from "./contracts.js";
import { toolError } from "./tool.js";

type Task = {
  label: string;
  reserved: number;
  spent: number;
  controller: AbortController;
  done: Promise<void>;
  content?: Content;
};

export function createTasks(signal: AbortSignal) {
  const tasks = new Map<string, Task>();
  const running = () =>
    [...tasks.values()].filter((task) => task.content === undefined);
  return {
    has: (id: string) => tasks.has(id),
    label: (id: string) => tasks.get(id)?.label,
    running: () => running().length,
    reserved: () =>
      running().reduce(
        (sum, task) => sum + Math.max(0, task.reserved - task.spent),
        0,
      ),
    spend(id: string, micros: number) {
      const task = tasks.get(id);
      if (task) task.spent += micros;
    },
    finished: (id: string) => tasks.get(id)?.content !== undefined,
    start(
      id: string,
      label: string,
      reserved: number,
      work: (signal: AbortSignal) => Promise<Content>,
    ) {
      const controller = new AbortController();
      const task: Task = {
        label,
        reserved,
        spent: 0,
        controller,
        done: Promise.resolve(),
      };
      task.done = work(AbortSignal.any([signal, controller.signal])).then(
        (content) => {
          task.content = content;
        },
        (error: unknown) => {
          task.content =
            error instanceof Suspended
              ? toolError(
                  "agent_failed",
                  "A background sub-agent can't wait for approval. Start it again without background.",
                )
              : toolError("agent_failed", "The sub-agent did not finish");
        },
      );
      tasks.set(id, task);
    },
    async wait(ids: readonly string[], timeoutMs: number) {
      let timer: NodeJS.Timeout | undefined;
      const waited = new AbortController();
      await Promise.race([
        Promise.all(ids.flatMap((id) => tasks.get(id)?.done ?? [])),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          signal.addEventListener("abort", resolve, {
            once: true,
            signal: waited.signal,
          });
        }),
      ]);
      clearTimeout(timer);
      waited.abort();
      signal.throwIfAborted();
    },
    take(id: string) {
      const content = tasks.get(id)?.content;
      if (content !== undefined) tasks.delete(id);
      return content;
    },
    stop(id: string) {
      tasks.get(id)?.controller.abort();
      tasks.delete(id);
    },
    async stopAll() {
      const stopped = [...tasks.values()];
      for (const task of stopped) task.controller.abort();
      tasks.clear();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(stopped.map((task) => task.done)),
        new Promise((resolve) => (timer = setTimeout(resolve, 5000))),
      ]);
      clearTimeout(timer);
    },
  };
}
export type Tasks = ReturnType<typeof createTasks>;
