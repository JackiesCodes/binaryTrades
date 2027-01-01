import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { getStrategy } from "@/lib/strategies";
import { MAX_SCRIPT_LENGTH, SCRIPT_STRATEGY_ID, ScriptError, checkScript } from "@/lib/strategies/script";
import { activeTrades, closeTrade, resolveBrokerSymbol } from "@/lib/trading/engine";
import { hoursLabel, sanitizeHours } from "@/lib/trading/hours";
import { sanitizeTrail, trailLabel } from "@/lib/trading/trail";
import { forUser, getSettings, log } from "@/lib/trading/store";
import type { Bot } from "@/lib/trading/types";
import { DATA_SYMBOLS, allowedMultipliers, guessDataSymbol, isAutoMultiplier, multiplierMessage } from "@/lib/trading/symbols";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  status: z.enum(["running", "paused"]).optional(),
  name: z.string().trim().min(1).max(60).optional(),
  broker_account_id: z.string().min(1).optional(),
  risk_percent: z.coerce.number().min(0.1).max(5).optional(),
  /** Fixed risk per trade in the account's currency; null switches back to risk_percent. */
  risk_amount: z.coerce.number().positive().max(1_000_000).nullable().optional(),
  /** 0 = Automatic trade size. */
  deriv_multiplier: z.coerce.number().int().min(0).max(10000).optional(),
  timeframe: z.coerce.number().int().positive().optional(),
  /** The market as the broker names it (e.g. XAUUSDm on Exness MT5); Deriv bots pick from Deriv's markets. */
  symbol: z.string().trim().min(1).max(30).optional(),
  price_source: z.enum(["deriv", "broker"]).optional(),
  strategy_params: z.record(z.coerce.number()).optional(),
  /** New source code for a script bot. */
  script: z.string().min(1).max(MAX_SCRIPT_LENGTH).optional(),
  /** When it may open new trades; null removes the limit. */
  trading_hours: z.unknown().optional(),
  /** Protect profits (break-even and trailing stop); null for a fixed stop. */
  trail: z.unknown().optional(),
});

type Ctx = { params: { id: string } };

export const PATCH = withUser<Ctx>(async (user, request, { params }) => {
  const store = forUser(user.id);
  const bot = await store.bots.get(params.id);
  if (!bot) return jsonError(404, "BOT_NOT_FOUND");

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const { strategy_params, script, trading_hours, trail, ...rest } = parsed.data;

  const patch: Partial<Bot> = { ...rest };
  if (trail !== undefined) {
    if (trail === null) patch.trail = null;
    else {
      const cfg = sanitizeTrail(trail);
      if (!cfg) return jsonError(400, "BAD_TRAIL", "Start and trail distances must be between 0.1 and 20 × the stop distance.");
      patch.trail = cfg;
    }
  }
  if (trading_hours !== undefined) {
    if (trading_hours === null) patch.trading_hours = null;
    else {
      const hours = sanitizeHours(trading_hours);
      if (!hours) return jsonError(400, "BAD_TRADING_HOURS", "Choose at least one day, hours between 00 and 24, and a valid time zone.");
      patch.trading_hours = hours;
    }
  }
  if (bot.strategy?.id === SCRIPT_STRATEGY_ID && (script !== undefined || strategy_params)) {
    const code = script ?? bot.strategy.code ?? "";
    const params = { ...bot.strategy.params, ...strategy_params };
    try {
      const check = await checkScript(code, params);
      // Keep only inputs the script still declares, plus the stop / target settings.
      const kept = Object.fromEntries(Object.entries(params).filter(([k]) => k in check.inputs || k === "atr_mult" || k === "rr"));
      patch.strategy = { id: SCRIPT_STRATEGY_ID, code, params: { ...check.inputs, ...kept } };
    } catch (error) {
      if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
      throw error;
    }
  } else if (script !== undefined) {
    return jsonError(400, "NOT_A_SCRIPT_BOT");
  } else if (strategy_params && bot.strategy && getStrategy(bot.strategy.id)) {
    patch.strategy = { ...bot.strategy, params: { ...bot.strategy.params, ...strategy_params } };
  }

  if (patch.broker_account_id !== undefined && patch.broker_account_id !== bot.broker_account_id) {
    if (bot.challenge && !bot.challenge.ended_at) return jsonError(409, "STOP_CHALLENGE_FIRST");
    if (!patch.broker_account_id || !(await store.brokers.get(patch.broker_account_id))) return jsonError(400, "UNKNOWN_BROKER");
    if ((await activeTrades(user.id, { bot_id: bot.id })).length) return jsonError(409, "CLOSE_TRADES_BEFORE_SWITCHING_ACCOUNT");
  }

  if (patch.symbol !== undefined) {
    if (patch.symbol === bot.symbol) delete patch.symbol;
    else {
      if ((await activeTrades(user.id, { bot_id: bot.id })).length) {
        return jsonError(409, "CLOSE_TRADES_BEFORE_CHANGING_SYMBOL", "Close this bot's open trade before changing its symbol.");
      }
      const brokerId = patch.broker_account_id ?? bot.broker_account_id;
      const broker = brokerId ? await store.brokers.get(brokerId) : null;
      const known = (s: string) => DATA_SYMBOLS.some((d) => d.value === s);
      if (!broker || broker.kind === "deriv") {
        if (!known(patch.symbol)) return jsonError(400, "INVALID_REQUEST", { symbol: ["Choose one of Deriv's markets"] });
        patch.data_symbol = patch.symbol;
        const allowed = allowedMultipliers(patch.symbol);
        const size = patch.deriv_multiplier ?? bot.deriv_multiplier;
        if (allowed && !isAutoMultiplier(size) && !allowed.includes(size)) patch.deriv_multiplier = 0; // Automatic size on the new market
      } else {
        // The chart / Deriv price feed follows the new name when it maps to a known market (XAUUSDm → frxXAUUSD).
        const guess = guessDataSymbol(patch.symbol);
        if (known(guess)) patch.data_symbol = guess;
      }
      patch.last_check = null;
    }
  }

  // A new symbol or account on a broker with its own names: use the account's spelling (XAUUSD → XAUUSDm).
  const switchedAccount = patch.broker_account_id !== undefined && patch.broker_account_id !== bot.broker_account_id;
  if (patch.symbol !== undefined || switchedAccount) {
    const target = patch.broker_account_id ?? bot.broker_account_id;
    const broker = target ? await store.brokers.get(target) : null;
    const wanted = patch.symbol ?? bot.symbol;
    const own = broker && broker.kind !== "deriv" ? await resolveBrokerSymbol(broker, wanted) : null;
    if (own?.symbol && own.symbol !== wanted) {
      if (own.symbol === bot.symbol) delete patch.symbol;
      else patch.symbol = own.symbol;
    }
  }

  if (patch.deriv_multiplier !== undefined) {
    const market = patch.symbol ?? bot.symbol;
    const allowed = allowedMultipliers(market);
    if (allowed && !isAutoMultiplier(patch.deriv_multiplier) && !allowed.includes(patch.deriv_multiplier)) return jsonError(400, "BAD_MULTIPLIER", multiplierMessage(market, patch.deriv_multiplier, allowed));
  }

  if (patch.status === "running") {
    if ((await getSettings(user.id)).kill_switch) return jsonError(409, "KILL_SWITCH_ON");
    if (!(patch.broker_account_id ?? bot.broker_account_id)) return jsonError(400, "BOT_NEEDS_BROKER");
    patch.paused_reason = null;
  } else if (patch.status === "paused") {
    patch.paused_reason = "Paused by you";
  }

  const updated = await store.bots.update(bot.id, patch);
  if (script !== undefined) await log("info", `Bot "${bot.name}" script updated`, { user_id: user.id, bot_id: bot.id });
  if (patch.symbol) await log("info", `Bot "${bot.name}" symbol: ${bot.symbol} → ${patch.symbol}`, { user_id: user.id, bot_id: bot.id });
  if (trail !== undefined) {
    await log("info", `Bot "${bot.name}" protect profits: ${patch.trail ? trailLabel(patch.trail) : "off (fixed stop)"}`, { user_id: user.id, bot_id: bot.id });
  }
  if (trading_hours !== undefined) {
    await log("info", `Bot "${bot.name}" trading hours: ${patch.trading_hours ? hoursLabel(patch.trading_hours) : "any time"}`, { user_id: user.id, bot_id: bot.id });
  }
  if (patch.status && patch.status !== bot.status) {
    await log("info", `Bot "${bot.name}" ${patch.status === "running" ? "started" : "paused"}`, { user_id: user.id, bot_id: bot.id });
  }
  return NextResponse.json(updated);
});

export const DELETE = withUser<Ctx>(async (user, _request, { params }) => {
  const store = forUser(user.id);
  const bot = await store.bots.get(params.id);
  if (!bot) return jsonError(404, "BOT_NOT_FOUND");
  for (const trade of await activeTrades(user.id, { bot_id: bot.id })) await closeTrade(trade, "Bot deleted");
  await store.bots.remove(bot.id);
  await log("info", `Bot "${bot.name}" deleted`, { user_id: user.id });
  return NextResponse.json({ ok: true });
});
