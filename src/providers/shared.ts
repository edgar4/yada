import type { ContentPart, Turn } from "../core/contracts.js";
import type { ClientSettings } from "./options.js";

export const clientOptions = (settings: ClientSettings) => ({
  apiKey: settings.apiKey ?? "unused",
  maxRetries: settings.maxRetries,
  ...(settings.timeoutMs && { timeout: settings.timeoutMs }),
  ...(settings.baseUrl && { baseURL: settings.baseUrl }),
  ...(settings.headers && { defaultHeaders: settings.headers }),
});

export const imageUrlParts = (parts: readonly ContentPart[]) =>
  parts.map((part) =>
    part.type === "text"
      ? part
      : {
          type: "image_url" as const,
          image_url: { url: `data:${part.mimeType};base64,${part.data}` },
        },
  );

export function withTrailingImages<M>(
  turns: readonly Turn[],
  convert: (turn: Turn) => M,
  imageMessage: (images: ContentPart[]) => M,
  skip?: (turn: Turn) => boolean,
): M[] {
  const messages: M[] = [];
  let images: ContentPart[] = [];
  const flush = () => {
    if (images.length) messages.push(imageMessage(images));
    images = [];
  };
  for (const turn of turns) {
    if (turn.role !== "tool") flush();
    messages.push(convert(turn));
    if (
      turn.role === "tool" &&
      typeof turn.content !== "string" &&
      !skip?.(turn)
    )
      images.push(...turn.content.filter((part) => part.type === "image"));
  }
  flush();
  return messages;
}

export const objectArgs = (args: unknown): Record<string, unknown> =>
  typeof args === "object" && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};

export const argumentsJson = (args: unknown) =>
  typeof args === "string" ? args : JSON.stringify(args);
