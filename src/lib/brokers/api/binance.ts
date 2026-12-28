import { createHmac } from "node:crypto";

import type { Candle } from "@/lib/strategies/types";
import { call, num } from "@/lib/brokers/api/http";
import { decimalsOf, priceText, roundToStep, sizeFromRisk } from "@/lib/brokers/api/sizing";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * Binance USDⓈ-M futures, one-way position mode (https://developers.binance.com/docs/derivatives/usds-margined-futures).
 * Credentials: { key, secret, env: "demo" | "live" }. Sizes are coins; profit is in USDT.
 * The stop and target are separate "algo" (conditional) orders that close the whole position,
 * the only way Binance takes them since November 2025. If the stop can't be placed, the trade
 * is closed straight away: a position is never left without its stop.
 */
type Json = Record<string, any>;

const host = (c: ApiCredentials) => (c.env === "live" ? "https://fapi.binance.com" : "https://demo-fapi.binance.com");

async function api<T = Json>(c: ApiCredentials, method: "GET" | "POST" | "DELETE", path: string, params: Record<string, unknown> = {}, signed = true): Promise<T> {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]));
  const q = new URLSearchParams(clean);
  if (signed) {
    q.set("recvWindow", "10000");
    q.set("timestamp", String(Date.now()));
    q.set("signature", createHmac("sha256", c.secret ?? "").update(q.toString()).digest("hex"));
  }
  const qs = q.toString();
  return call<T>(`${host(c)}${path}${qs ? `?${qs}` : ""}`, {
    method,
    headers: signed ? { "X-MBX-APIKEY": c.key ?? "" } : {},
    name: "Binance",
    message: (b) => {
      const x = b as Json;
      return x?.msg ? `${x.msg}${x.code ? ` (${x.code})` : ""}` : undefined;
    },
  });
}

interface Inst {
  step: number;
  minQty: number;
  maxQty: number;
  tick: number;
  minNotional: number;
  quote: string;
}
let infoCache: { at: number; host: string; map: Map<string, Inst> } | null = null;

async function instrument(c: ApiCredentials, symbol: string): Promise<Inst> {
  if (!infoCache || infoCache.host !== host(c) || Date.now() - infoCache.at > 3600_000) {
    const ex = await api<{ symbols: Json[] }>(c, "GET", "/fapi/v1/exchangeInfo", {}, false);
    const map = new Map<string, Inst>();
    for (const s of ex.symbols ?? []) {
      const f = (t: string) => (s.filters ?? []).find((x: Json) => x.filterType === t) ?? {};
      const lot = f("MARKET_LOT_SIZE").stepSize ? f("MARKET_LOT_SIZE") : f("LOT_SIZE");
      map.set(String(s.symbol), {
        step: num(lot.stepSize, num(f("LOT_SIZE").stepSize, 0.001)),
        minQty: num(lot.minQty, num(f("LOT_SIZE").minQty, 0.001)),
        maxQty: num(lot.maxQty, 0),
        tick: num(f("PRICE_FILTER").tickSize, 0.01),
        minNotional: num(f("MIN_NOTIONAL").notional, 0),
        quote: String(s.quoteAsset ?? ""),
      });
    }
    infoCache = { at: Date.now(), host: host(c), map };
  }
  const i = infoCache.map.get(symbol);
  if (!i) throw new BrokerError(`Binance has no USDⓈ-M future called ${symbol} (use names like BTCUSDT)`);
  return i;
}

async function book(c: ApiCredentials, symbol: string) {
  const t = await api<Json>(c, "GET", "/fapi/v1/ticker/bookTicker", { symbol }, false);
  const bid = num(t.bidPrice), ask = num(t.askPrice);
  if (!(bid > 0 && ask > 0)) throw new BrokerError(`Binance has no price for ${symbol}`);
  return { bid, ask, mid: (bid + ask) / 2 };
}

async function info(c: ApiCredentials): Promise<AccountInfo> {
  const a = await api<Json>(c, "GET", "/fapi/v2/account");
  return {
    login: c.key ? `key …${c.key.slice(-6)}` : "Binance",
    server: c.env === "live" ? "Binance futures" : "Binance futures demo",
    currency: "USD",
    balance: num(a.totalWalletBalance),
    equity: num(a.totalMarginBalance, num(a.totalWalletBalance)),
    is_demo: c.env !== "live",
  };
}

async function positionRows(c: ApiCredentials, symbol?: string): Promise<Json[]> {
  return api<Json[]>(c, "GET", "/fapi/v3/positionRisk", { symbol });
}

/** Cancel the stop/target orders left on a symbol (after the position closed). */
async function cancelProtection(c: ApiCredentials, symbol: string): Promise<void> {
  await api(c, "DELETE", "/fapi/v1/algoOpenOrders", { symbol }).catch(() => undefined);
  await api(c, "DELETE", "/fapi/v1/allOpenOrders", { symbol }).catch(() => undefined);
}

async function marketClose(c: ApiCredentials, symbol: string): Promise<void> {
  const p = (await positionRows(c, symbol)).find((x) => num(x.positionAmt) !== 0);
  if (p) {
    const amt = num(p.positionAmt);
    await api(c, "POST", "/fapi/v1/order", { symbol, side: amt > 0 ? "SELL" : "BUY", type: "MARKET", quantity: String(Math.abs(amt)), reduceOnly: "true" });
  }
  await cancelProtection(c, symbol);
}

const INTERVALS = new Set(["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d"]);
const tf = (s: number) => (s % 86400 === 0 ? `${s / 86400}d` : s % 3600 === 0 ? `${s / 3600}h` : `${s / 60}m`);
const clientId = (comment: string, tag: string) => `${comment.replace(/[^A-Za-z0-9_-]/g, "")}-${tag}-${Date.now().toString(36)}`.slice(0, 36);

export const binance: BrokerAdapter = {
  kind: "binance",
  name: "Binance futures",
  sizeUnit: "units",

  account: info,

  async snapshot(c) {
    const [account, rows] = await Promise.all([info(c), positionRows(c)]);
    const positions: BrokerPosition[] = rows
      .filter((p) => num(p.positionAmt) !== 0)
      .map((p) => ({
        ref: String(p.symbol),
        symbol: String(p.symbol),
        side: num(p.positionAmt) > 0 ? "buy" : "sell",
        size: Math.abs(num(p.positionAmt)),
        entry: num(p.entryPrice),
        current: num(p.markPrice, NaN) || null,
        pnl: num(p.unRealizedProfit),
        sl: null,
        tp: null,
      }));
    return { account, positions };
  },

  price: async (c, symbol) => (await book(c, symbol)).mid,

  async open(c, r) {
    const [inst, q] = await Promise.all([instrument(c, r.symbol), book(c, r.symbol)]);
    if (!/^USD/.test(inst.quote)) throw new BrokerError(`binaryTrades trades Binance's USDT/USDC futures only (${r.symbol} is quoted in ${inst.quote})`);
    const entry = r.side === "buy" ? q.ask : q.bid;
    const qty = sizeFromRisk({ riskMoney: r.riskMoney, stopDistance: Math.abs(entry - r.sl), valuePerPoint: 1, step: inst.step, min: inst.minQty, max: inst.maxQty || undefined });
    if (inst.minNotional && qty * entry < inst.minNotional) {
      throw new BrokerError(`Binance needs an order worth at least ${inst.minNotional} USDT on ${r.symbol}; this risk and stop make one of ${(qty * entry).toFixed(2)}`);
    }
    const order = await api<Json>(c, "POST", "/fapi/v1/order", {
      symbol: r.symbol,
      side: r.side === "buy" ? "BUY" : "SELL",
      type: "MARKET",
      quantity: String(qty),
      newClientOrderId: clientId(r.comment, "o"),
      newOrderRespType: "RESULT",
    });
    const exitSide = r.side === "buy" ? "SELL" : "BUY";
    const dp = decimalsOf(inst.tick);
    const protect = (type: "STOP_MARKET" | "TAKE_PROFIT_MARKET", price: number, tag: string) =>
      api(c, "POST", "/fapi/v1/algoOrder", {
        algoType: "CONDITIONAL",
        symbol: r.symbol,
        side: exitSide,
        type,
        triggerPrice: priceText(roundToStep(price, inst.tick), dp),
        closePosition: "true",
        workingType: "MARK_PRICE",
        clientAlgoId: clientId(r.comment, tag),
      });
    try {
      await protect("STOP_MARKET", r.sl, "sl");
    } catch (error) {
      await marketClose(c, r.symbol).catch(() => undefined);
      throw new BrokerError(`${(error as Error).message} — the stop could not be placed, so the trade was closed again`);
    }
    let note: string | undefined;
    if (r.tp !== null) {
      try {
        await protect("TAKE_PROFIT_MARKET", r.tp, "tp");
      } catch (error) {
        note = `target not placed (${(error as Error).message}); the stop is in place`;
      }
    }
    return { ref: r.symbol, size: num(order.executedQty, qty) || qty, entry: num(order.avgPrice, entry) || entry, note };
  },

  async close(c, t: TradeRef) {
    await marketClose(c, t.symbol);
    await new Promise((r) => setTimeout(r, 800));
    return (await binance.closedResult(c, t)) ?? { pnl: null, exit: null };
  },

  async closedResult(c, t) {
    const since = Date.parse(t.opened_at) - 60_000;
    const open = (await positionRows(c, t.symbol)).some((x) => num(x.positionAmt) !== 0);
    if (open) return null;
    await cancelProtection(c, t.symbol); // the target or stop that didn't fire
    const income = await api<Json[]>(c, "GET", "/fapi/v1/income", { symbol: t.symbol, startTime: String(since), limit: "1000" });
    const rows = income.filter((x) => ["REALIZED_PNL", "COMMISSION", "FUNDING_FEE"].includes(String(x.incomeType)));
    if (!rows.some((x) => x.incomeType === "REALIZED_PNL")) return null;
    const trades = await api<Json[]>(c, "GET", "/fapi/v1/userTrades", { symbol: t.symbol, startTime: String(since), limit: "100" }).catch(() => [] as Json[]);
    return { pnl: rows.reduce((s, x) => s + num(x.income), 0), exit: trades.length ? num(trades.at(-1)!.price) : null };
  },

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    const interval = tf(timeframe);
    if (!INTERVALS.has(interval)) throw new BrokerError(`Binance has no ${interval} candles`);
    const out: Candle[] = [];
    let endTime: number | undefined;
    while (out.length < count) {
      const rows = await api<Array<Array<number | string>>>(c, "GET", "/fapi/v1/klines", { symbol, interval, limit: String(Math.min(1500, count - out.length)), endTime }, false);
      if (!rows.length) break;
      out.unshift(...rows.map((k) => ({ epoch: Math.floor(num(k[0]) / 1000), open: num(k[1]), high: num(k[2]), low: num(k[3]), close: num(k[4]) })));
      endTime = num(rows[0]![0]) - 1;
      if (rows.length < 1500) break;
    }
    const seen = new Set<number>();
    return out.filter((k) => !seen.has(k.epoch) && seen.add(k.epoch)).sort((a, b) => a.epoch - b.epoch);
  },
};
