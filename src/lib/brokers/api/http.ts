import { BrokerError } from "@/lib/brokers/api/types";

/** fetch with a time limit; throws BrokerError with the broker's own message on HTTP errors. */
export async function call<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number; name: string; message?: (body: unknown) => string | undefined },
): Promise<T> {
  const { timeoutMs = 15_000, name, message, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
  } catch (error) {
    const e = error as Error;
    throw new BrokerError(`${name} did not answer (${e.name === "TimeoutError" ? "timed out" : e.message})`);
  }
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const own = message?.(body) ?? defaultMessage(body);
    throw new BrokerError(`${name}: ${own || `HTTP ${res.status}`}`);
  }
  return body as T;
}

function defaultMessage(body: unknown): string | undefined {
  if (typeof body === "string") return body.slice(0, 200) || undefined;
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["errorMessage", "message", "msg", "error", "retMsg", "s"]) {
      const v = b[k];
      if (typeof v === "string" && v) return v.slice(0, 200);
    }
  }
  return undefined;
}

export const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Seconds → a label like "15m", "1h", "1d" for brokers that take those. */
export function tfLabel(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.round(seconds / 60)}m`;
}
