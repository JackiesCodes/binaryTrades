/**
 * "Broker disconnected" alert: an account that was working and has not answered for
 * BROKER_DOWN_AFTER_MS tells the user once, and once more when it answers again.
 */
import type { BrokerAccount, NotifyMarks } from "@/lib/trading/types";

export const BROKER_DOWN_AFTER_MS = 10 * 60_000;

export const BROKER_DOWN_PREFIX = "Broker disconnected:";

type Down = NonNullable<NotifyMarks["broker_down"]>;

/** Next down-state for the user's accounts, plus the lines to log. Pure. */
export function watchBrokers(
  brokers: Pick<BrokerAccount, "id" | "label" | "status" | "error" | "last_sync_at">[],
  prev: Down | undefined,
  now = Date.now(),
): { next: Down; warn: { id: string; message: string }[]; back: { id: string; message: string }[] } {
  const next: Down = {};
  const warn: { id: string; message: string }[] = [];
  const back: { id: string; message: string }[] = [];
  for (const b of brokers) {
    const was = prev?.[b.id];
    // Never connected yet (still being set up): not a disconnection.
    const down = b.status !== "connected" && Boolean(b.last_sync_at || was);
    if (!down) {
      if (was?.warned) back.push({ id: b.id, message: `${b.label} is answering again` });
      continue;
    }
    const since = was?.since ?? new Date(now).toISOString();
    let warned = was?.warned ?? false;
    if (!warned && now - Date.parse(since) >= BROKER_DOWN_AFTER_MS) {
      warned = true;
      const why = b.error ? ` (${b.error.slice(0, 160)})` : "";
      warn.push({ id: b.id, message: `${BROKER_DOWN_PREFIX} ${b.label} hasn't answered for 10 minutes${why}. Its bots can't trade until it's back.` });
    }
    next[b.id] = { since, warned };
  }
  return { next, warn, back };
}
