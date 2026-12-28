import { createHmac } from "node:crypto";

import type { Candle } from "@/lib/strategies/types";
import { call, num } from "@/lib/brokers/api/http";
import { decimalsOf, priceText, roundToStep, sizeFromRisk } from "@/lib/brokers/api/sizing";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * Bybit v5 API, USDT perpetual futures ("linear"), one-way position mode
 * (https://bybit-exchange.github.io/docs/v5/intro). Credentials: { key, secret, env: "demo" | "testnet" | "live" }.
 * Sizes are coins (BTCUSDT 0.01 = 0.01 BTC); profit is in USDT. A key needs "Contract - Orders & Positions"
 * permission and should NOT have withdrawals enabled.
 */
type Json = Record<string, any>;

const HOSTS: Record<string, string> = {
  live: "https://api.bybit.com",
  demo: "https://api-demo.bybit.com",
  testnet: "https://api-testnet.bybit.com",
};
const host = (c: ApiCredentials) => HOSTS[c.env ?? "demo"] ?? HOSTS.demo!;
const RECV = "10000";

async function api<T = Json>(c: ApiCredentials, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}, signed = true): Promise<T> {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const query = method === "GET" ? new URLSearchParams(clean as Record<string, string>).toString() : "";
  const body = method === "POST" ? JSON.stringify(clean) : undefined;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (signed) {
    const ts = String(Date.now());
    headers["X-BAPI-API-KEY"] = c.key ?? "";
    headers["X-BAPI-TIMESTAMP"] = ts;
    headers["X-BAPI-RECV-WINDOW"] = RECV;
    headers["X-BAPI-SIGN-TYPE"] = "2";
    headers["X-BAPI-SIGN"] = createHmac("sha256", c.secret ?? "").update(ts + (c.key ?? "") + RECV + (body ?? query)).digest("hex");
  }
  const res = await call<{ retCode: number; retMsg: string; result: T }>(`${host(c)}${path}${query ? `?${query}` : ""}`, {
    method,
    headers,
    body,
    name: "Bybit",
  });
  if (res.retCode !== 0) throw new BrokerError(`Bybit: ${res.retMsg || `error ${res.retCode}`}`);
  return res.result;
}

interface Inst {
  qtyStep: number;
  minQty: number;
  maxQty: number;
  tick: number;
  quote: string;
}
const instCache = new Map<string, { at: number; i: Inst }>();

async function instrument(c: ApiCredentials, symbol: string): Promise<Inst> {
  const key = `${host(c)}|${symbol}`;
  const hit = instCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.i;
  const r = await api<{ list: Json[] }>(c, "GET", "/v5/market/instruments-info", { category: "linear", symbol }, false);
  const x = r.list?.[0];
  if (!x) throw new BrokerError(`Bybit has no USDT perpetual called ${symbol} (use names like BTCUSDT)`);
  const i: Inst = {
    qtyStep: num(x.lotSizeFilter?.qtyStep, 0.001),
    minQty: num(x.lotSizeFilter?.minOrderQty, 0.001),
    maxQty: num(x.lotSizeFilter?.maxMktOrderQty ?? x.lotSizeFilter?.maxOrderQty, 0),
    tick: num(x.priceFilter?.tickSize, 0.01),
    quote: String(x.quoteCoin ?? x.settleCoin ?? ""),
  };
  instCache.set(key, { at: Date.now(), i });
  return i;
}

async function ticker(c: ApiCredentials, symbol: string) {
  const r = await api<{ list: Json[] }>(c, "GET", "/v5/market/tickers", { category: "linear", symbol }, false);
  const t = r.list?.[0];
  if (!t) throw new BrokerError(`Bybit has no price for ${symbol}`);
  const bid = num(t.bid1Price, num(t.lastPrice));
  const ask = num(t.ask1Price, num(t.lastPrice));
  return { bid, ask, mid: (bid + ask) / 2 };
}

async function info(c: ApiCredentials): Promise<AccountInfo> {
  const [w, me] = await Promise.all([
    api<{ list: Json[] }>(c, "GET", "/v5/account/wallet-balance", { accountType: "UNIFIED" }),
    api<Json>(c, "GET", "/v5/user/query-api").catch(() => ({}) as Json),
  ]);
  const a = w.list?.[0] ?? {};
  return {
    login: String(me.userID ?? me.id ?? "Bybit"),
    server: c.env === "live" ? "Bybit" : c.env === "testnet" ? "Bybit testnet" : "Bybit demo trading",
    currency: "USD",
    balance: num(a.totalWalletBalance),
    equity: num(a.totalEquity, num(a.totalWalletBalance)),
    is_demo: c.env !== "live",
  };
}

const INTERVAL: Record<number, string> = { 60: "1", 180: "3", 300: "5", 900: "15", 1800: "30", 3600: "60", 7200: "120", 14400: "240", 21600: "360", 43200: "720", 86400: "D" };
const linkId = (comment: string) => `${comment.replace(/[^A-Za-z0-9_-]/g, "")}-${Date.now().toString(36)}`.slice(0, 36);

export const bybit: BrokerAdapter = {
  kind: "bybit",
  name: "Bybit",
  sizeUnit: "units",

  account: info,

  async snapshot(c) {
    const [account, pos] = await Promise.all([info(c), api<{ list: Json[] }>(c, "GET", "/v5/position/list", { category: "linear", settleCoin: "USDT" })]);
    const positions: BrokerPosition[] = (pos.list ?? [])
      .filter((p) => num(p.size) > 0)
      .map((p) => ({
        ref: String(p.symbol),
        symbol: String(p.symbol),
        side: p.side === "Sell" ? "sell" : "buy",
        size: num(p.size),
        entry: num(p.avgPrice),
        current: num(p.markPrice, NaN) || null,
        pnl: num(p.unrealisedPnl),
        sl: num(p.stopLoss) || null,
        tp: num(p.takeProfit) || null,
      }));
    return { account, positions };
  },

  price: async (c, symbol) => (await ticker(c, symbol)).mid,

  async open(c, r) {
    const [inst, q] = await Promise.all([instrument(c, r.symbol), ticker(c, r.symbol)]);
    if (!/^USD/.test(inst.quote)) throw new BrokerError(`binaryTrades trades Bybit's USDT perpetuals only (${r.symbol} is quoted in ${inst.quote})`);
    const entry = r.side === "buy" ? q.ask : q.bid;
    const qty = sizeFromRisk({ riskMoney: r.riskMoney, stopDistance: Math.abs(entry - r.sl), valuePerPoint: 1, step: inst.qtyStep, min: inst.minQty, max: inst.maxQty || undefined });
    const dp = decimalsOf(inst.tick);
    const placed = await api<{ orderId: string }>(c, "POST", "/v5/order/create", {
      category: "linear",
      symbol: r.symbol,
      side: r.side === "buy" ? "Buy" : "Sell",
      orderType: "Market",
      qty: String(qty),
      positionIdx: 0,
      tpslMode: "Full",
      stopLoss: priceText(roundToStep(r.sl, inst.tick), dp),
      takeProfit: r.tp !== null ? priceText(roundToStep(r.tp, inst.tick), dp) : undefined,
      orderLinkId: linkId(r.comment),
    });
    let fill = entry;
    try {
      const o = await api<{ list: Json[] }>(c, "GET", "/v5/order/realtime", { category: "linear", orderId: placed.orderId });
      fill = num(o.list?.[0]?.avgPrice, entry) || entry;
    } catch {
      // the price we quoted is close enough until the next sync
    }
    // One-way mode: the position is the symbol.
    return { ref: r.symbol, size: qty, entry: fill };
  },

  async close(c, t: TradeRef) {
    const pos = await api<{ list: Json[] }>(c, "GET", "/v5/position/list", { category: "linear", symbol: t.symbol });
    const p = pos.list?.find((x) => num(x.size) > 0);
    if (p) {
      await api(c, "POST", "/v5/order/create", {
        category: "linear",
        symbol: t.symbol,
        side: p.side === "Buy" ? "Sell" : "Buy",
        orderType: "Market",
        qty: String(p.size),
        reduceOnly: true,
        positionIdx: 0,
      });
    }
    await new Promise((r) => setTimeout(r, 800));
    return (await bybit.closedResult(c, t)) ?? { pnl: null, exit: null };
  },

  async closedResult(c, t) {
    const since = Date.parse(t.opened_at) - 60_000;
    const r = await api<{ list: Json[] }>(c, "GET", "/v5/position/closed-pnl", { category: "linear", symbol: t.symbol, startTime: String(since), limit: "50" });
    const rows = (r.list ?? []).filter((x) => num(x.createdTime ?? x.updatedTime) >= since);
    if (!rows.length) return null;
    // Bybit's closed P&L is already after trading fees and funding.
    const pnl = rows.reduce((s, x) => s + num(x.closedPnl), 0);
    const latest = rows.reduce((a, b) => (num(b.updatedTime) > num(a.updatedTime) ? b : a));
    return { pnl, exit: num(latest.avgExitPrice, NaN) || null };
  },

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    const interval = INTERVAL[timeframe];
    if (!interval) throw new BrokerError(`Bybit has no ${timeframe / 60}-minute candles`);
    const out: Candle[] = [];
    let end: number | undefined;
    while (out.length < count) {
      const r = await api<{ list: string[][] }>(c, "GET", "/v5/market/kline", { category: "linear", symbol, interval, limit: String(Math.min(1000, count - out.length)), end: end ? String(end) : undefined }, false);
      const rows = r.list ?? [];
      if (!rows.length) break;
      for (const k of rows) out.push({ epoch: Math.floor(num(k[0]) / 1000), open: num(k[1]), high: num(k[2]), low: num(k[3]), close: num(k[4]) });
      end = num(rows.at(-1)![0]) - 1;
      if (rows.length < 1000) break;
    }
    const seen = new Set<number>();
    return out.filter((k) => !seen.has(k.epoch) && seen.add(k.epoch)).sort((a, b) => a.epoch - b.epoch);
  },
};
