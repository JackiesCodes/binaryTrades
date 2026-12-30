import { NextResponse } from "next/server";

import { withUser } from "@/lib/auth/users";
import { jsonError } from "@/lib/http";
import { EQUITY_POINTS, thinPoints } from "@/lib/trading/state";
import { forUser } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

const DAYS = 30;
const MAX_TRADES = 2000;

/**
 * One account's balance over the last 30 days, rebuilt from its closed trades (today's balance, minus
 * each later trade's result). Asked for only when someone opens that account on the Overview, so the
 * dashboard's regular refresh stays as light as before however many accounts are connected.
 */
export const GET = withUser<{ params: { id: string } }>(async (user, _request, { params }) => {
  const store = forUser(user.id);
  const broker = await store.brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  const now = Date.now();
  const since = new Date(now - DAYS * 86400_000).toISOString();
  const rows = await store.trades.all({
    eq: { broker_account_id: broker.id, status: "closed" },
    since: { field: "closed_at", value: since },
    order: { field: "closed_at", ascending: false },
    limit: MAX_TRADES,
  });
  const points: { t: number; balance: number }[] = [{ t: now, balance: broker.balance }];
  let balance = broker.balance;
  for (const t of rows) {
    if (!t.closed_at) continue;
    points.push({ t: Date.parse(t.closed_at), balance });
    balance -= t.pnl;
    points.push({ t: Date.parse(t.closed_at) - 1, balance });
  }
  points.push({ t: Math.min(now - DAYS * 86400_000, (points.at(-1)?.t ?? now) - 1), balance });
  points.reverse();
  return NextResponse.json(
    { currency: broker.currency, points: thinPoints(points, EQUITY_POINTS), trades: rows.length, capped: rows.length >= MAX_TRADES },
    // Fine to reuse for a minute: the engine settles trades once a minute.
    { headers: { "cache-control": "private, max-age=60" } },
  );
});
