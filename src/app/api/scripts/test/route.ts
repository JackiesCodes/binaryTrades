import { NextResponse } from "next/server";
import { z } from "zod";

import { derivCandles } from "@/lib/brokers/deriv";
import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { runBacktest } from "@/lib/strategies/backtest";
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

/** Closed candles of the higher timeframes the script reads with higher(…), as a live bot gets them. */
async function higherFor(code: string, dataSymbol: string, timeframe: number): Promise<Record<string, Candle[]> | undefined> {
  const tfs = higherTimeframes(code).filter((tf) => tf > timeframe && tf % timeframe === 0);
  if (!tfs.length) return undefined;
  const now = Date.now() / 1000;
  const out: Record<string, Candle[]> = {};
  await Promise.all(
    tfs.map(async (tf) => {
      // If one can't be loaded the script builds it from the test's own candles instead.
      const c = await derivCandles(dataSymbol, tf, HIGHER_CANDLES).catch(() => []);
      const closed = c.filter((k) => k.epoch + tf <= now);
      if (closed.length) out[String(tf)] = closed;
    }),
  );
  return out;
}

export const POST = withUser(async (_user, request) => {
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
  if (!input.data_symbol || !input.timeframe) {
    return NextResponse.json({ inputs: check.inputs, logs: check.logs, has_on_alert: check.hasOnAlert, has_on_bar: check.hasOnBar });
  }

  if (input.alert) {
    if (!check.hasOnAlert) return jsonError(400, "SCRIPT_ERROR", "This script has no onAlert(alert, i) function.");
    try {
      const recent = await derivCandles(input.data_symbol, input.timeframe, 400);
      const last = recent.at(-1);
      const d = await runScriptAlert(
        input.code,
        recent,
        params,
        {
          live: false,
          account: { broker: "test", balance: 10000, equity: 10000, currency: "USD", is_demo: true },
          broker_position: null,
          higher: await higherFor(input.code, input.data_symbol, input.timeframe),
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
  try {
    candles = await derivCandles(input.data_symbol, input.timeframe, input.bars);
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
      higher: await higherFor(input.code, input.data_symbol, input.timeframe),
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
      ...result,
      trades: result.trades.slice(-200),
    });
  } catch (error) {
    if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
    throw error;
  }
});
