import type { Candle } from "@/lib/strategies/types";
import { call, num } from "@/lib/brokers/api/http";
import { priceText, sizeFromRisk } from "@/lib/brokers/api/sizing";
import {
  BrokerError,
  type AccountInfo,
  type ApiCredentials,
  type BrokerAdapter,
  type BrokerPosition,
  type CloseResult,
  type OpenRequest,
  type OpenResult,
  type TradeRef,
} from "@/lib/brokers/api/types";

/**
 * OANDA v20 REST API (https://developer.oanda.com/rest-live-v20/introduction/).
 * Credentials: { token, account_id, env: "practice" | "live" }. Sizes are units of the
 * base currency (EUR_USD 1000 = €1,000); markets are named like "EUR_USD", "XAU_USD".
 */
type Json = Record<string, any>;

const host = (c: ApiCredentials) => (c.env === "live" ? "https://api-fxtrade.oanda.com" : "https://api-fxpractice.oanda.com");

function req<T = Json>(c: ApiCredentials, path: string, init: RequestInit = {}): Promise<T> {
  return call<T>(host(c) + path, {
    ...init,
    name: "OANDA",
    headers: {
      Authorization: `Bearer ${c.token}`,
      "Content-Type": "application/json",
      "Accept-Datetime-Format": "UNIX",
      ...(init.headers ?? {}),
    },
    message: (b) => (b as Json)?.errorMessage,
  });
}

const acct = (c: ApiCredentials) => `/v3/accounts/${encodeURIComponent(c.account_id ?? "")}`;

const GRANULARITY: Record<number, string> = { 5: "S5", 60: "M1", 300: "M5", 900: "M15", 1800: "M30", 3600: "H1", 7200: "H2", 14400: "H4", 86400: "D" };

interface Instrument {
  name: string;
  displayPrecision: number;
  tradeUnitsPrecision: number;
  minimumTradeSize: string;
  maximumOrderUnits?: string;
}

const instrumentCache = new Map<string, { at: number; i: Instrument }>();

async function instrument(c: ApiCredentials, name: string): Promise<Instrument> {
  const key = `${c.env}|${c.account_id}|${name}`;
  const hit = instrumentCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.i;
  const res = await req<{ instruments: Instrument[] }>(c, `${acct(c)}/instruments?instruments=${encodeURIComponent(name)}`);
  const i = res.instruments?.[0];
  if (!i) throw new BrokerError(`OANDA has no market called ${name} on this account (use names like EUR_USD or XAU_USD)`);
  instrumentCache.set(key, { at: Date.now(), i });
  return i;
}

interface Quote {
  mid: number;
  bid: number;
  ask: number;
  /** Account currency per 1 unit of the quote currency, for a loss. */
  lossRate: number | null;
}

async function quotes(c: ApiCredentials, names: string[], currency?: string): Promise<Map<string, Quote>> {
  const out = new Map<string, Quote>();
  if (!names.length) return out;
  const res = await req<{ prices: Json[]; homeConversions?: Json[] }>(
    c,
    `${acct(c)}/pricing?instruments=${encodeURIComponent([...new Set(names)].join(","))}&includeHomeConversions=true`,
  );
  const conv = new Map((res.homeConversions ?? []).map((h) => [String(h.currency), num(h.accountLoss, NaN)]));
  for (const p of res.prices ?? []) {
    const bid = num(p.bids?.[0]?.price ?? p.closeoutBid, NaN);
    const ask = num(p.asks?.[0]?.price ?? p.closeoutAsk, NaN);
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) continue;
    const quoteCcy = String(p.instrument).split("_")[1] ?? "";
    let lossRate: number | null = conv.get(quoteCcy) ?? null;
    if (lossRate === null || !Number.isFinite(lossRate)) {
      const f = num(p.quoteHomeConversionFactors?.negativeUnits, NaN);
      lossRate = Number.isFinite(f) ? f : quoteCcy && quoteCcy === currency ? 1 : null;
    }
    out.set(String(p.instrument), { bid, ask, mid: (bid + ask) / 2, lossRate });
  }
  return out;
}

async function info(c: ApiCredentials): Promise<AccountInfo & { id: string }> {
  const { account: a } = await req<{ account: Json }>(c, `${acct(c)}/summary`);
  return {
    id: String(a.id),
    login: String(a.id),
    server: c.env === "live" ? "OANDA live" : "OANDA practice",
    currency: String(a.currency),
    balance: num(a.balance),
    equity: num(a.NAV, num(a.balance)),
    is_demo: c.env !== "live",
  };
}

export const oanda: BrokerAdapter = {
  kind: "oanda",
  name: "OANDA",
  sizeUnit: "units",

  async symbols(c) {
    const r = await req<{ instruments?: Array<{ name?: string }> }>(c, `${acct(c)}/instruments`);
    return (r.instruments ?? []).map((i) => String(i.name ?? "")).filter(Boolean);
  },

  async discover(c) {
    const res = await req<{ accounts: Array<{ id: string }> }>(c, "/v3/accounts");
    if (!res.accounts?.length) throw new BrokerError("OANDA: this token has no accounts");
    return res.accounts.map((a) => ({ ...c, account_id: a.id }));
  },

  account: (c) => info(c),

  async snapshot(c) {
    const [account, open] = await Promise.all([info(c), req<{ trades: Json[] }>(c, `${acct(c)}/openTrades`)]);
    const trades = open.trades ?? [];
    const q = await quotes(c, trades.map((t) => String(t.instrument)), account.currency).catch(() => new Map<string, Quote>());
    const positions: BrokerPosition[] = trades.map((t) => {
      const units = num(t.currentUnits);
      return {
        ref: String(t.id),
        symbol: String(t.instrument),
        side: units >= 0 ? "buy" : "sell",
        size: Math.abs(units),
        entry: num(t.price),
        current: q.get(String(t.instrument))?.mid ?? null,
        pnl: num(t.unrealizedPL),
        sl: t.stopLossOrder?.price ? num(t.stopLossOrder.price) : null,
        tp: t.takeProfitOrder?.price ? num(t.takeProfitOrder.price) : null,
      };
    });
    return { account, positions };
  },

  async price(c, symbol) {
    const q = (await quotes(c, [symbol])).get(symbol);
    if (!q) throw new BrokerError(`OANDA has no price for ${symbol}`);
    return q.mid;
  },

  async open(c, r: OpenRequest): Promise<OpenResult> {
    const [inst, account] = await Promise.all([instrument(c, r.symbol), info(c)]);
    const q = (await quotes(c, [r.symbol], account.currency)).get(r.symbol);
    if (!q) throw new BrokerError(`OANDA has no price for ${r.symbol} right now (market closed?)`);
    if (q.lossRate === null) throw new BrokerError(`OANDA did not give a currency conversion for ${r.symbol}`);
    const entry = r.side === "buy" ? q.ask : q.bid;
    const units = sizeFromRisk({
      riskMoney: r.riskMoney,
      stopDistance: Math.abs(entry - r.sl),
      valuePerPoint: q.lossRate,
      step: 10 ** -inst.tradeUnitsPrecision,
      min: num(inst.minimumTradeSize, 1),
      max: num(inst.maximumOrderUnits, 0) || undefined,
    });
    const dp = inst.displayPrecision;
    const res = await req<Json>(c, `${acct(c)}/orders`, {
      method: "POST",
      body: JSON.stringify({
        order: {
          type: "MARKET",
          instrument: r.symbol,
          units: (r.side === "buy" ? units : -units).toFixed(inst.tradeUnitsPrecision),
          timeInForce: "FOK",
          positionFill: "DEFAULT",
          stopLossOnFill: { price: priceText(r.sl, dp), timeInForce: "GTC" },
          ...(r.tp !== null ? { takeProfitOnFill: { price: priceText(r.tp, dp), timeInForce: "GTC" } } : {}),
          clientExtensions: { tag: "binaryTrades", comment: r.comment },
          tradeClientExtensions: { tag: "binaryTrades", comment: r.comment },
        },
      }),
    });
    const fill = res.orderFillTransaction;
    const opened = fill?.tradeOpened;
    if (!opened?.tradeID) {
      const why = res.orderCancelTransaction?.reason ?? res.orderRejectTransaction?.rejectReason ?? "the order was not filled";
      throw new BrokerError(`OANDA: ${String(why).replace(/_/g, " ").toLowerCase()}`);
    }
    return { ref: String(opened.tradeID), size: Math.abs(num(opened.units, units)), entry: num(opened.price ?? fill.price, entry) };
  },

  async close(c, t: TradeRef): Promise<CloseResult> {
    const res = await req<Json>(c, `${acct(c)}/trades/${encodeURIComponent(t.ref)}/close`, {
      method: "PUT",
      body: JSON.stringify({ units: "ALL" }),
    });
    const fill = res.orderFillTransaction;
    if (!fill) throw new BrokerError(`OANDA: could not close trade ${t.ref}`);
    // What it did to the balance: profit/loss, plus financing, minus commission and fees.
    const pnl = num(fill.pl) + num(fill.financing) - num(fill.commission) - num(fill.guaranteedExecutionFee);
    return { pnl, exit: num(fill.price, NaN) || null };
  },

  async closedResult(c, t) {
    const { trade } = await req<{ trade: Json }>(c, `${acct(c)}/trades/${encodeURIComponent(t.ref)}`);
    if (!trade || trade.state !== "CLOSED") return null;
    return { pnl: num(trade.realizedPL) + num(trade.financing), exit: num(trade.averageClosePrice, NaN) || null };
  },

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    const g = GRANULARITY[timeframe];
    if (!g) throw new BrokerError(`OANDA has no ${timeframe / 60}-minute candles`);
    const res = await req<{ candles: Json[] }>(
      c,
      `/v3/instruments/${encodeURIComponent(symbol)}/candles?granularity=${g}&count=${Math.min(5000, Math.max(1, count))}&price=M`,
    );
    return (res.candles ?? []).map((k) => ({
      epoch: Math.floor(num(k.time)),
      open: num(k.mid?.o),
      high: num(k.mid?.h),
      low: num(k.mid?.l),
      close: num(k.mid?.c),
    }));
  },
};

