import { contentText } from "../client/validate.js";
import type { Job } from "../client/index.js";

export const unreadSteering = (
  job: Job | undefined,
  steered: ReadonlyMap<string, string>,
): string[] =>
  job
    ? job.steering
        .filter((item) => !item.consumed && steered.has(item.id))
        .map((item) => contentText(item.input))
    : [...steered.values()];
