const names = new Set([
  "TimeoutError",
  "FetchError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
]);
const aborts = new Set(["AbortError", "APIUserAbortError"]);
const codes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"]);
type Shape = {
  status?: unknown;
  code?: unknown;
  name?: unknown;
  cause?: { code?: unknown } | null;
};

export function transient(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { status, code, name, cause } = error as Shape;
  const kinds = [name, error.constructor.name];
  if (kinds.some((kind) => aborts.has(String(kind)))) return false;
  if (typeof status === "number")
    return status === 408 || status === 429 || status >= 500;
  return (
    kinds.some((kind) => names.has(String(kind))) ||
    [code, cause?.code].some(
      (value) =>
        typeof value === "string" &&
        (codes.has(value) || value.startsWith("UND_ERR_")),
    )
  );
}

const maxRetryAfterMs = 60_000;
const retryAfterMs = (error: unknown) => {
  const headers = (error as { headers?: unknown } | null)?.headers;
  const value =
    headers instanceof Headers
      ? headers.get("retry-after")
      : typeof headers === "object" && headers !== null
        ? (headers as Record<string, unknown>)["retry-after"]
        : undefined;
  if (typeof value !== "string" || !value.trim()) return 0;
  const ms = /^\s*\d+(\.\d+)?\s*$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Math.min(maxRetryAfterMs, Math.max(0, ms || 0));
};

export const retryDelayMs = (error: unknown, attempt: number) =>
  Math.max(500 * 2 ** attempt * (0.5 + Math.random() / 2), retryAfterMs(error));
