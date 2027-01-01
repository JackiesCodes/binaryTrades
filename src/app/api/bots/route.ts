import { NextResponse } from "next/server";
import { z } from "zod";

import { needsVerifiedEmail, withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { randomToken } from "@/lib/secrets";
import { defaultParams, getStrategy } from "@/lib/strategies";
import { MAX_SCRIPT_LENGTH, SCRIPT_STRATEGY_ID, ScriptError, checkScript } from "@/lib/strategies/script";
import { AUTO_MULTIPLIER, allowedMultipliers, guessDataSymbol, isAutoMultiplier, multiplierMessage } from "@/lib/trading/symbols";
import { resolveBrokerSymbol } from "@/lib/trading/engine";
import { forUser, getSettings, log, newId, nowIso } from "@/lib/trading/store";
import { sanitizeTrail } from "@/lib/trading/trail";
import type { Bot } from "@/lib/trading/types";

export const dynamic = "force-dynamic";

const botInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  source: z.enum(["builtin", "tradingview"]),
  broker_account_id: z.string().min(1),
  symbol: z.string().trim().min(1).max(30),
  data_symbol: z.string().trim().max(30).optional(),
  timeframe: z.coerce.number().int().positive().default(3600),
  strategy_id: z.string().optional(),
  strategy_params: z.record(z.coerce.number()).optional(),
  risk_percent: z.coerce.number().min(0.1).max(5).default(1),
  risk_amount: z.coerce.number().positive().max(1_000_000).nullable().optional(),
  /** 0 = Automatic trade size (the default): binaryTrades picks Deriv's multiplier per trade. */
  deriv_multiplier: z.coerce.number().int().min(0).max(10000).optional(),
  /** "broker": read candles from the bot's own MT5 account (bridge EA). */
  price_source: z.enum(["deriv", "broker"]).default("deriv"),
  /** JavaScript source, for strategy_id "script". */
  script: z.string().max(MAX_SCRIPT_LENGTH).optional(),
  /** Start trading straight away instead of creating the bot paused. */
  start: z.boolean().optional(),
  /** Protect profits: { start_r, distance_r, no_target }, or null for off. */
  trail: z.unknown().optional(),
});

export const GET = withUser(async (user) => NextResponse.json(await forUser(user.id).bots.all({ order: { field: "created_at" } })));

export const POST = withUser(async (user, request) => {
  const blocked = needsVerifiedEmail(user);
  if (blocked) return blocked;
  const parsed = botInputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const input = parsed.data;
  const store = forUser(user.id);

  const broker = await store.brokers.get(input.broker_account_id);
  if (!broker) return jsonError(400, "UNKNOWN_BROKER");
  const multiplier = input.deriv_multiplier ?? AUTO_MULTIPLIER;
  const allowed = broker.kind === "deriv" ? allowedMultipliers(input.symbol) : null;
  if (allowed && !isAutoMultiplier(multiplier) && !allowed.includes(multiplier)) return jsonError(400, "BAD_MULTIPLIER", multiplierMessage(input.symbol, multiplier, allowed));

  let strategy: Bot["strategy"] = null;
  if (input.source === "builtin" && input.strategy_id === SCRIPT_STRATEGY_ID) {
    if (!input.script?.trim()) return jsonError(400, "SCRIPT_REQUIRED");
    const params = { atr_mult: 2, rr: 2, ...input.strategy_params };
    try {
      const check = await checkScript(input.script, params);
      strategy = { id: SCRIPT_STRATEGY_ID, params: { ...check.inputs, ...params }, code: input.script };
    } catch (error) {
      if (error instanceof ScriptError) return jsonError(400, "SCRIPT_ERROR", error.message);
      throw error;
    }
  } else if (input.source === "builtin") {
    const def = getStrategy(input.strategy_id ?? "");
    if (!def) return jsonError(400, "UNKNOWN_STRATEGY");
    strategy = { id: def.id, params: { ...defaultParams(def), ...input.strategy_params } };
  }

  // The broker's own name for the market (XAUUSD → XAUUSDm on an Exness "m" account), when it's clear which.
  const own = broker.kind !== "deriv" ? await resolveBrokerSymbol(broker, input.symbol) : null;
  const symbol = own?.symbol ?? input.symbol;

  const startNow = Boolean(input.start) && !(await getSettings(user.id)).kill_switch;
  const existing = await store.bots.all();
  const bot: Bot = {
    id: newId(),
    user_id: user.id,
    name: input.name,
    source: input.source,
    broker_account_id: broker.id,
    symbol,
    data_symbol: input.data_symbol || guessDataSymbol(symbol),
    price_source: broker.kind !== "deriv" ? input.price_source : "deriv",
    timeframe: input.timeframe,
    strategy,
    status: startNow ? "running" : "paused",
    paused_reason: startNow ? null : input.start ? "Kill switch is on — start the bot after releasing it" : "New bot — press Start when ready",
    risk_percent: input.risk_percent,
    risk_amount: input.risk_amount ?? null,
    deriv_multiplier: multiplier,
    trail: sanitizeTrail(input.trail),
    magic: nextMagic(existing),
    webhook_passphrase: randomToken(18),
    last_bar_epoch: null,
    last_signal_at: null,
    created_at: nowIso(),
  };
  await store.bots.insert(bot);
  if (symbol !== input.symbol) {
    await log("info", `Bot "${bot.name}": ${input.symbol} is called ${symbol} on ${broker.label}, so the bot uses ${symbol}`, { user_id: user.id, bot_id: bot.id });
  }
  await log("info", `Bot "${bot.name}" created on ${broker.label}${broker.is_demo ? " (demo)" : ""}${startNow ? " and started" : ""}`, {
    user_id: user.id,
    bot_id: bot.id,
  });
  return NextResponse.json(bot, { status: 201 });
});

function nextMagic(existing: Bot[]): number {
  const used = new Set(existing.map((b) => b.magic));
  let magic = 770001;
  while (used.has(magic)) magic++;
  return magic;
}
