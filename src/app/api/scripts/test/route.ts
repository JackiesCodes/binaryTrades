import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { runBacktest } from "@/lib/strategies/backtest";
import { marketHistory } from "@/lib/trading/engine";
import { sanitizeTrail } from "@/lib/trading/trail";
import { HIGHER_CANDLES, MAX_SCRIPT_LENGTH, ScriptError, checkScript, higherTimeframes, runScriptAlert, scriptStrategy } from "@/lib/strategies/script";
import type { Candle } from "@/lib/strategies/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const schema = z.object({
  code: z.string().min(1).max(MAX_SCRIPT_LENGTH),
  params: z.record(z.coerce.number()).optional(),
  /** Without these, the script is only checked (syntax, onBar, inputs). */
  data_symbol: z.string().trim().min(1).max(30).optional(),
  /** Test on this broker account's own candles for `symbol` (e.g. XAUUSDm on Exness) instead of Deriv's. */
  broker_account_id: z.string().max(64).optional(),
  symbol: z.string().trim().max(40).optional(),
  timeframe: z.coerce.number().int().positive().optional(),
  bars: z.coerce.number().int().min(300).max(5000).default(3000),
  risk_percent: z.coerce.number().min(0.1).max(5).default(1),
  /** Fixed risk per trade, as a bot set to "Fixed $" (replaces risk_percent). */
  risk_amount: z.coerce.number().positive().max(1_000_000).nullable().optional(),
  cost_percent: z.coerce.number().min(0).max(1).default(0.02),
  /** The bot's Protect profits setting, so the test trails winners as the bot will. */
  trail: z.unknown().optional(),
  /** A sample TradingView alert to run through onAlert(alert, i) on the latest candles. */
  alert: z.record(z.unknown()).optional(),
});

type Market = { broker_account_id?: string; symbol?: string; data_symbol?: string };

/** Closed candles of the higher timeframes the script reads with higher(…), as a live bot gets them. */
async function higherFor(userId: string, code: string, market: Market, timeframe: number): Promise<Record<string, Candle[]> | undefined> {
  const tfs = higherTimeframes(code).filter((tf) => tf > timeframe && tf % timeframe === 0);
  if (!tfs.length) return undefined;
  const now = Date.now() / 1000;
  const out: Record<string, Candle[]> = {};
  await Promise.all(
    tfs.map(async (tf) => {
      // If one can't be loaded the script builds it from the test's own candles instead.
      const c = await marketHistory(userId, { ...market, timeframe: tf, count: HIGHER_CANDLES })
        .then((h) => h.candles)
        .catch(() => []);
      const closed = c.filter((k) => k.epoch + tf <= now);
      if (closed.length) out[String(tf)] = closed;
    }),
  );
  return out;
}

export const POST = withUser(async (user, request) => {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const input = parsed.data;
  const params = { atr_mult: 2, rr: 2, ...input.params };

  let check;
  try {
    check = await checkScript(input.code, params);
  } catch (error) {
    if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
    throw error;
  }
  const market: Market = { broker_account_id: input.broker_account_id, symbol: input.symbol, data_symbol: input.data_symbol };
  if (!(input.data_symbol || (input.broker_account_id && input.symbol)) || !input.timeframe) {
    return NextResponse.json({ inputs: check.inputs, logs: check.logs, has_on_alert: check.hasOnAlert, has_on_bar: check.hasOnBar });
  }

  if (input.alert) {
    if (!check.hasOnAlert) return jsonError(400, "SCRIPT_ERROR", "This script has no onAlert(alert, i) function.");
    try {
      const recent = (await marketHistory(user.id, { ...market, timeframe: input.timeframe, count: 400 })).candles;
      const last = recent.at(-1);
      const d = await runScriptAlert(
        input.code,
        recent,
        params,
        {
          live: false,
          account: { broker: "test", balance: 10000, equity: 10000, currency: "USD", is_demo: true },
          broker_position: null,
          higher: await higherFor(user.id, input.code, market, input.timeframe),
        },
        input.alert,
      );
      return NextResponse.json({
        inputs: check.inputs,
        logs: d.logs,
        alert_decision: {
          action: d.action === 1 ? "buy" : d.action === -1 ? "sell" : d.action === 0 ? "close" : null,
          stop: d.stop,
          target: d.target,
          last_close: last?.close ?? null,
          last_time: last?.epoch ?? null,
        },
      });
    } catch (error) {
      if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
      return jsonError(502, "MARKET_DATA_UNAVAILABLE", (error as Error).message);
    }
  }

  let candles;
  let history;
  try {
    history = await marketHistory(user.id, { ...market, timeframe: input.timeframe, count: input.bars, min: 300 });
    candles = history.candles;
  } catch (error) {
    return jsonError(502, "MARKET_DATA_UNAVAILABLE", (error as Error).message);
  }
  if (candles.length < 300) return jsonError(422, "NOT_ENOUGH_HISTORY");

  try {
    const trail = sanitizeTrail(input.trail);
    const def = await scriptStrategy(input.code, "Script", {
      live: false,
      account: { broker: "test", balance: 10000, equity: 10000, currency: "USD", is_demo: true },
      broker_position: null,
      trail,
      higher: await higherFor(user.id, input.code, market, input.timeframe),
    });
    const result = runBacktest(candles, def, params, {
      trail,
      initialBalance: 10000,
      riskPercent: input.risk_percent,
      riskAmount: input.risk_amount ?? undefined,
      costPercent: input.cost_percent,
      timeframe: input.timeframe,
    });
    return NextResponse.json({
      inputs: check.inputs,
      logs: check.logs,
      range: { from: candles[0]!.epoch, to: candles[candles.length - 1]!.epoch, bars: candles.length },
      prices: { source: history.source, symbol: history.symbol, note: history.note ?? null },
      ...result,
      trades: result.trades.slice(-200),
    });
  } catch (error) {
    if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
    throw error;
  }
});
