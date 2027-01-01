import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { defaultParams, getStrategy } from "@/lib/strategies";
import { optimise, runBacktest } from "@/lib/strategies/backtest";
import { marketHistory } from "@/lib/trading/engine";
import { inTradingHours, sanitizeHours } from "@/lib/trading/hours";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const schema = z.object({
  action: z.enum(["backtest", "optimise"]),
  /** Deriv's market; optional when a broker account and its symbol are given. */
  data_symbol: z.string().min(1).optional(),
  /** Test on this broker account's own candles for `symbol` (e.g. XAUUSDm on Exness). */
  broker_account_id: z.string().max(64).optional(),
  symbol: z.string().trim().max(40).optional(),
  timeframe: z.coerce.number().int().positive(),
  bars: z.coerce.number().int().min(300).max(5000).default(5000),
  strategy_id: z.string().optional(),
  params: z.record(z.coerce.number()).optional(),
  risk_percent: z.coerce.number().min(0.1).max(5).default(1),
  cost_percent: z.coerce.number().min(0).max(1).default(0.02),
  initial_balance: z.coerce.number().min(100).default(10000),
  /** Only open trades in these hours (a bot's "Only trade during set hours"); backtest only. */
  trading_hours: z.unknown().optional(),
});

export const POST = withUser(async (user, request) => {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const input = parsed.data;

  if (!input.data_symbol && !(input.broker_account_id && input.symbol)) return jsonError(400, "INVALID_REQUEST", { data_symbol: ["Choose a market"] });
  let candles;
  let history;
  try {
    history = await marketHistory(user.id, { ...input, count: input.bars, min: 300 });
    candles = history.candles;
  } catch (error) {
    return jsonError(502, "MARKET_DATA_UNAVAILABLE", (error as Error).message);
  }
  if (candles.length < 300) return jsonError(422, "NOT_ENOUGH_HISTORY");

  const options = {
    initialBalance: input.initial_balance,
    riskPercent: input.risk_percent,
    costPercent: input.cost_percent,
    timeframe: input.timeframe,
  };
  const range = {
    from: candles[0]!.epoch,
    to: candles[candles.length - 1]!.epoch,
    bars: candles.length,
    prices: { source: history.source, symbol: history.symbol, note: history.note ?? null },
  };

  if (input.action === "optimise") {
    return NextResponse.json({ range, leaderboard: optimise(candles, options) });
  }

  const def = getStrategy(input.strategy_id ?? "");
  if (!def) return jsonError(400, "UNKNOWN_STRATEGY");
  const params = { ...defaultParams(def), ...input.params };
  const hours = input.trading_hours === undefined || input.trading_hours === null ? null : sanitizeHours(input.trading_hours);
  if (input.trading_hours && !hours) return jsonError(400, "BAD_TRADING_HOURS");
  const result = runBacktest(candles, def, params, hours ? { ...options, canOpen: (epoch) => inTradingHours(hours, new Date(epoch * 1000)) } : options);
  return NextResponse.json({
    range,
    params,
    ...result,
    trades: result.trades.slice(-200),
    // Every trade's open time and result, for the by-hour and by-weekday charts.
    trade_times: result.trades.map((t) => [t.entry_epoch, Math.round(t.pnl * 100) / 100]),
    // With hours set, the same test without them, for a side-by-side comparison.
    ...(hours ? { hours, baseline: runBacktest(candles, def, params, options).metrics } : {}),
  });
});
