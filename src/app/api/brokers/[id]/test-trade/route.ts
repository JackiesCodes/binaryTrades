import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { ADAPTERS, type ApiBrokerKind } from "@/lib/brokers/api";
import { jsonError, zodError } from "@/lib/http";
import { apiCredentials, isApiBroker, resolveBrokerSymbol } from "@/lib/trading/engine";
import { forUser, log } from "@/lib/trading/store";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: { id: string } };
type Step = { step: string; ok: boolean; ms: number; detail: string };

const schema = z.object({ symbol: z.string().trim().min(2).max(40) });

/**
 * Checks a cloud broker connection end to end with one tiny trade: read the account, read a price, open a
 * buy with its stop and target, see it among the open positions, close it, read the result. Demo accounts only.
 */
export const POST = withUser<Ctx>(async (user, request, { params }) => {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const store = forUser(user.id);
  const broker = await store.brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  if (!isApiBroker(broker)) return jsonError(400, "INVALID_REQUEST", "The test trade is for cloud-connected brokers (MetaRPC, MetaApi, cTrader, ...).");
  if (!broker.is_demo) return jsonError(400, "INVALID_REQUEST", "The test trade only runs on demo accounts.");

  const api = ADAPTERS[broker.kind as ApiBrokerKind];
  const c = apiCredentials(broker);
  const steps: Step[] = [];
  // Use the account's own name for the market: "XAUUSD" is "XAUUSDm" on Exness, other names on other brokers.
  const match = await resolveBrokerSymbol(broker, parsed.data.symbol);
  const symbol = match?.symbol ?? parsed.data.symbol;
  if (match && !match.symbol && match.candidates.length) {
    steps.push({ step: `Find ${parsed.data.symbol} on this account`, ok: false, ms: 0, detail: `Not found. Similar: ${match.candidates.slice(0, 6).join(", ")}` });
    return NextResponse.json({ ok: false, steps });
  }
  if (match?.symbol && !match.exact) steps.push({ step: `Find ${parsed.data.symbol} on this account`, ok: true, ms: 0, detail: `It's called ${match.symbol} here` });
  const run = async <T,>(step: string, fn: () => Promise<T>, detail: (v: T) => string): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const v = await fn();
      steps.push({ step, ok: true, ms: Date.now() - t0, detail: detail(v) });
      return v;
    } catch (error) {
      steps.push({ step, ok: false, ms: Date.now() - t0, detail: (error as Error).message });
      return null;
    }
  };
  const done = async () => {
    const ok = steps.every((s) => s.ok);
    await log(ok ? "info" : "warn", `${broker.label}: connection test on ${symbol} ${ok ? "passed" : `failed at "${steps.find((s) => !s.ok)?.step}"`}`, { user_id: user.id });
    return NextResponse.json({ ok, steps });
  };

  const snap = await run("Read the account", () => api.snapshot(c), (s) => `${s.account.login} · ${s.account.currency} ${s.account.equity.toFixed(2)} · ${s.positions.length} open position(s)`);
  if (!snap) return done();
  const price = await run(`Read the ${symbol} price`, () => api.price(c, symbol), (p) => String(p));
  if (!price) return done();

  // Stop and target 0.1% away; a few dollars at risk, so the broker's minimum size is normally used.
  const riskMoney = Math.max(5, snap.account.equity * 0.002);
  const opened = await run(
    "Open a test buy with stop and target",
    () => api.open(c, { symbol, side: "buy", riskMoney, sl: price * 0.999, tp: price * 1.001, comment: "bt:connection-test", magic: 0 }),
    (o) => `ticket ${o.ref} · size ${o.size} · entry ${o.entry ?? "?"}`,
  );
  if (!opened) return done();

  await new Promise((r) => setTimeout(r, 2000));
  const seen = await run(
    "See it among the open positions",
    async () => {
      const s = await api.snapshot(c);
      const p = s.positions.find((x) => x.ref === opened.ref);
      if (!p) throw new Error(`ticket ${opened.ref} is not among the ${s.positions.length} open position(s)`);
      return p;
    },
    (p) => `${p.side} ${p.size} ${p.symbol} · stop ${p.sl ?? "none"} · target ${p.tp ?? "none"} · P/L ${p.pnl.toFixed(2)}`,
  );

  const closed = await run(
    "Close it",
    () => api.close(c, { ref: opened.ref, symbol, side: "buy", size: opened.size, opened_at: new Date(Date.now() - 60_000).toISOString() }),
    (r) => (r.pnl !== null ? `closed · result ${r.pnl.toFixed(2)}${r.exit ? ` at ${r.exit}` : ""}` : "closed (result not in the history yet)"),
  );
  if (!closed && seen) steps.push({ step: "Close it yourself", ok: false, ms: 0, detail: `Close ticket ${opened.ref} in your MT5 app.` });
  return done();
});
