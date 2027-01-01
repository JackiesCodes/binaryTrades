import type { Candle } from "@/lib/strategies/types";
import { call, num } from "@/lib/brokers/api/http";
import { sizeFromRisk } from "@/lib/brokers/api/sizing";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * cTrader Open API (https://help.ctrader.com/open-api/), JSON over WebSocket. Works with every cTrader
 * broker (IC Markets, Pepperstone, FxPro, ...). Users sign in at cTrader and approve binaryTrades; no
 * password is ever typed here. The site owner registers one app at openapi.ctrader.com and sets
 * CTRADER_CLIENT_ID and CTRADER_CLIENT_SECRET.
 *
 * Credentials: { access_token, refresh_token, expires_at, account_id (ctidTraderAccountId), live: "1" | "0" }.
 * Message numbers and fields follow spotware/openapi-proto-messages.
 */
type Json = Record<string, any>;

const PT = {
  ERROR: 2142,
  HEARTBEAT: 51,
  APP_AUTH: 2100,
  ACCOUNT_AUTH: 2102,
  NEW_ORDER: 2106,
  CLOSE_POSITION: 2111,
  ASSET_LIST: 2112,
  SYMBOLS_LIST: 2114,
  SYMBOL_BY_ID: 2116,
  SYMBOLS_FOR_CONVERSION: 2118,
  TRADER: 2121,
  RECONCILE: 2124,
  EXECUTION_EVENT: 2126,
  ORDER_ERROR_EVENT: 2132,
  TRENDBARS: 2137,
  ACCOUNTS_BY_TOKEN: 2149,
  DEALS_BY_POSITION: 2179,
  UNREALIZED_PNL: 2187,
} as const;
const EXEC = { ACCEPTED: 2, FILLED: 3, REJECTED: 7, PARTIAL: 11 } as const;
const PERIOD: Record<number, number> = { 60: 1, 120: 2, 180: 3, 240: 4, 300: 5, 600: 6, 900: 7, 1800: 8, 3600: 9, 14400: 10, 43200: 11, 86400: 12 };
/** Prices in spots and trendbars, and relative stops, are integers in 1/100000 of a price unit. */
const SCALE = 100_000;

export function ctraderApp(): { clientId: string; clientSecret: string } {
  const clientId = process.env.CTRADER_CLIENT_ID ?? "";
  const clientSecret = process.env.CTRADER_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) throw new BrokerError("cTrader isn't set up on this site yet (the owner needs to add CTRADER_CLIENT_ID and CTRADER_CLIENT_SECRET)");
  return { clientId, clientSecret };
}

/** Where users approve binaryTrades at cTrader. */
export function ctraderAuthorizeUrl(redirectUri: string, state: string): string {
  const { clientId } = ctraderApp();
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope: "trading", product: "web", state });
  return `https://id.ctrader.com/my/settings/openapi/grantingaccess/?${q}`;
}

/** Swaps the code from cTrader's sign-in (or a refresh token) for tokens. */
export async function ctraderToken(grant: { code: string; redirectUri: string } | { refreshToken: string }) {
  const { clientId, clientSecret } = ctraderApp();
  const q = new URLSearchParams(
    "code" in grant
      ? { grant_type: "authorization_code", code: grant.code, redirect_uri: grant.redirectUri, client_id: clientId, client_secret: clientSecret }
      : { grant_type: "refresh_token", refresh_token: grant.refreshToken, client_id: clientId, client_secret: clientSecret },
  );
  const r = await call<Json>(`https://openapi.ctrader.com/apps/token?${q}`, { name: "cTrader", message: (b) => (b as Json)?.description ?? (b as Json)?.errorCode });
  const access = r.accessToken ?? r.access_token;
  if (!access) throw new BrokerError(`cTrader did not give a token: ${r.description ?? r.errorCode ?? "unknown error"}`);
  const expiresIn = num(r.expiresIn ?? r.expires_in, 2_592_000);
  return { access_token: String(access), refresh_token: String(r.refreshToken ?? r.refresh_token ?? ""), expires_at: String(Date.now() + expiresIn * 1000) };
}

/** One short WebSocket session: authorise the app (and the account), run the requests, close. */
async function session<T>(c: ApiCredentials, live: boolean, work: (send: Send) => Promise<T>, accountAuth = true): Promise<T> {
  const { clientId, clientSecret } = ctraderApp();
  const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WS) throw new BrokerError("This server can't open WebSocket connections");
  const ws = new WS(`wss://${live ? "live" : "demo"}.ctraderapi.com:5036`);
  const waiting = new Map<string, { resolve: (m: Json) => void; reject: (e: Error) => void; done: (m: Json) => boolean; timer: ReturnType<typeof setTimeout> }>();
  let seq = 0;
  const fail = (e: Error) => {
    for (const w of waiting.values()) {
      clearTimeout(w.timer);
      w.reject(e);
    }
    waiting.clear();
  };
  ws.onmessage = (ev) => {
    let m: Json;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (m.payloadType === PT.HEARTBEAT) return;
    const id = m.clientMsgId as string | undefined;
    const w = id ? waiting.get(id) : undefined;
    if (!w) return;
    if (m.payloadType === PT.ERROR || m.payloadType === PT.ORDER_ERROR_EVENT) {
      clearTimeout(w.timer);
      waiting.delete(id!);
      const p = m.payload ?? {};
      w.reject(new BrokerError(`cTrader: ${p.description ?? p.errorCode ?? "error"}${p.description && p.errorCode ? ` (${p.errorCode})` : ""}`));
      return;
    }
    if (m.payloadType === PT.EXECUTION_EVENT && m.payload?.executionType === EXEC.REJECTED) {
      clearTimeout(w.timer);
      waiting.delete(id!);
      w.reject(new BrokerError(`cTrader rejected the order${m.payload?.errorCode ? `: ${m.payload.errorCode}` : ""}`));
      return;
    }
    if (w.done(m)) {
      clearTimeout(w.timer);
      waiting.delete(id!);
      w.resolve(m.payload ?? {});
    }
  };
  ws.onerror = () => fail(new BrokerError("cTrader connection failed"));
  ws.onclose = () => fail(new BrokerError("cTrader closed the connection"));
  const send: Send = (payloadType, payload, done = (m) => m.payloadType === payloadType + 1, timeoutMs = 20_000) =>
    new Promise<Json>((resolve, reject) => {
      const id = `bt${++seq}`;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new BrokerError("cTrader did not answer in time"));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, done, timer });
      ws.send(JSON.stringify({ clientMsgId: id, payloadType, payload }));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new BrokerError("cTrader did not answer (connection timed out)")), 15_000);
      ws.onopen = () => {
        clearTimeout(t);
        resolve();
      };
    });
    await send(PT.APP_AUTH, { clientId, clientSecret });
    if (accountAuth) await send(PT.ACCOUNT_AUTH, { ctidTraderAccountId: Number(c.account_id), accessToken: c.access_token });
    return await work(send);
  } finally {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
}
type Send = (payloadType: number, payload: Json, done?: (m: Json) => boolean, timeoutMs?: number) => Promise<Json>;

const acc = (c: ApiCredentials) => Number(c.account_id);
const isLive = (c: ApiCredentials) => c.live === "1";
const money = (v: unknown, digits: unknown) => num(v) / 10 ** num(digits, 2);

interface Meta {
  symbols: Json[];
  assets: Map<number, string>;
}
const metaCache = new Map<string, { at: number; m: Meta }>();
async function meta(c: ApiCredentials, send: Send): Promise<Meta> {
  const key = `${c.live}|${c.account_id}`;
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.m;
  const [s, a] = await Promise.all([send(PT.SYMBOLS_LIST, { ctidTraderAccountId: acc(c) }), send(PT.ASSET_LIST, { ctidTraderAccountId: acc(c) })]);
  const m: Meta = { symbols: s.symbol ?? [], assets: new Map(((a.asset ?? []) as Json[]).map((x) => [num(x.assetId), String(x.displayName ?? x.name)])) };
  metaCache.set(key, { at: Date.now(), m });
  return m;
}

function findSymbol(m: Meta, name: string): Json {
  const s = m.symbols.find((x) => x.symbolName === name) ?? m.symbols.find((x) => String(x.symbolName).toUpperCase() === name.toUpperCase());
  if (!s) throw new BrokerError(`cTrader has no symbol called ${name} on this account`);
  return s;
}

async function spot(c: ApiCredentials, send: Send, symbolId: number): Promise<{ bid: number; ask: number }> {
  // The latest one-minute bar's close: one request, always answered (spot events carry no request id).
  const bars = await send(PT.TRENDBARS, { ctidTraderAccountId: acc(c), symbolId, period: 1, fromTimestamp: Date.now() - 10 * 60_000, toTimestamp: Date.now(), count: 1 });
  const b = (bars.trendbar ?? []).at(-1);
  if (!b) throw new BrokerError("cTrader has no price for this symbol right now (market closed?)");
  const close = (num(b.low) + num(b.deltaClose)) / SCALE;
  return { bid: close, ask: close };
}

async function traderInfo(c: ApiCredentials, send: Send): Promise<{ account: AccountInfo; depositAssetId: number; moneyDigits: number }> {
  const [t, pnl, m] = await Promise.all([send(PT.TRADER, { ctidTraderAccountId: acc(c) }), send(PT.UNREALIZED_PNL, { ctidTraderAccountId: acc(c) }), meta(c, send)]);
  const tr = t.trader ?? {};
  const digits = num(tr.moneyDigits, 2);
  const balance = money(tr.balance, digits);
  const open = ((pnl.positionUnrealizedPnL ?? []) as Json[]).reduce((s, p) => s + money(p.netUnrealizedPnL, pnl.moneyDigits ?? digits), 0);
  return {
    account: {
      login: String(tr.traderLogin ?? c.account_id),
      server: `${tr.brokerName ?? "cTrader"} ${isLive(c) ? "live" : "demo"}`,
      currency: m.assets.get(num(tr.depositAssetId)) ?? "USD",
      balance,
      equity: balance + open,
      is_demo: !isLive(c),
    },
    depositAssetId: num(tr.depositAssetId),
    moneyDigits: digits,
  };
}

/** Value in the deposit currency of 1 unit of the quote currency, through cTrader's conversion chain. */
async function quoteRate(c: ApiCredentials, send: Send, light: Json, depositAssetId: number, price: number): Promise<number> {
  const quote = num(light.quoteAssetId);
  if (quote === depositAssetId) return 1;
  if (num(light.baseAssetId) === depositAssetId) return 1 / price;
  const chain = await send(PT.SYMBOLS_FOR_CONVERSION, { ctidTraderAccountId: acc(c), firstAssetId: quote, lastAssetId: depositAssetId });
  let rate = 1;
  let asset = quote;
  for (const s of (chain.symbol ?? []) as Json[]) {
    const p = (await spot(c, send, num(s.symbolId))).bid;
    if (num(s.baseAssetId) === asset) {
      rate *= p;
      asset = num(s.quoteAssetId);
    } else {
      rate /= p;
      asset = num(s.baseAssetId);
    }
  }
  if (asset !== depositAssetId) throw new BrokerError("cTrader: could not convert this symbol's profit to the account currency");
  return rate;
}

function dealResult(deals: Json[]) {
  const closing = deals.filter((d) => d.closePositionDetail);
  if (!closing.length) return null;
  const pnl = closing.reduce((s, d) => {
    const x = d.closePositionDetail;
    const dg = x.moneyDigits ?? d.moneyDigits;
    return s + money(x.grossProfit, dg) + money(x.swap, dg) + money(x.commission, dg);
  }, 0);
  return { pnl, exit: num(closing.at(-1)!.executionPrice, NaN) || null };
}

export const ctrader: BrokerAdapter = {
  kind: "ctrader",
  name: "cTrader",
  sizeUnit: "lots",

  symbols: (c) => session(c, isLive(c), async (send) => (await meta(c, send)).symbols.map((s) => String(s.symbolName ?? "")).filter(Boolean)),

  async refresh(c) {
    // Tokens last about 30 days: renew a week before they run out.
    if (!c.refresh_token || num(c.expires_at, 0) - Date.now() > 7 * 86400_000) return null;
    return { ...c, ...(await ctraderToken({ refreshToken: c.refresh_token })) };
  },

  async discover(c) {
    const r = await session(c, false, (send) => send(PT.ACCOUNTS_BY_TOKEN, { accessToken: c.access_token }), false);
    const list = (r.ctidTraderAccount ?? []) as Json[];
    if (!list.length) throw new BrokerError("cTrader: no trading accounts were shared with binaryTrades");
    return list.map((a) => ({ ...c, account_id: String(a.ctidTraderAccountId), live: a.isLive ? "1" : "0" }));
  },

  account: (c) => session(c, isLive(c), async (send) => (await traderInfo(c, send)).account),

  snapshot: (c) =>
    session(c, isLive(c), async (send) => {
      const [{ account }, rec, pnl, m] = await Promise.all([
        traderInfo(c, send),
        send(PT.RECONCILE, { ctidTraderAccountId: acc(c) }),
        send(PT.UNREALIZED_PNL, { ctidTraderAccountId: acc(c) }),
        meta(c, send),
      ]);
      const upnl = new Map(((pnl.positionUnrealizedPnL ?? []) as Json[]).map((p) => [String(p.positionId), money(p.netUnrealizedPnL, pnl.moneyDigits)]));
      const positions: BrokerPosition[] = ((rec.position ?? []) as Json[]).map((p) => {
        const light = m.symbols.find((s) => num(s.symbolId) === num(p.tradeData?.symbolId));
        return {
          ref: String(p.positionId),
          symbol: String(light?.symbolName ?? p.tradeData?.symbolId),
          side: p.tradeData?.tradeSide === 2 ? "sell" : "buy",
          size: num(p.tradeData?.volume) / 100, // units
          entry: num(p.price),
          current: null,
          pnl: upnl.get(String(p.positionId)) ?? 0,
          sl: num(p.stopLoss) || null,
          tp: num(p.takeProfit) || null,
        };
      });
      return { account, positions };
    }),

  price: (c, symbol) =>
    session(c, isLive(c), async (send) => {
      const s = findSymbol(await meta(c, send), symbol);
      return (await spot(c, send, num(s.symbolId))).bid;
    }),

  open: (c, r) =>
    session(c, isLive(c), async (send) => {
      const m = await meta(c, send);
      const light = findSymbol(m, r.symbol);
      const symbolId = num(light.symbolId);
      const [full, q, t] = await Promise.all([send(PT.SYMBOL_BY_ID, { ctidTraderAccountId: acc(c), symbolId: [symbolId] }), spot(c, send, symbolId), traderInfo(c, send)]);
      const s = (full.symbol ?? [])[0] ?? {};
      const entry = q.bid;
      const rate = await quoteRate(c, send, light, t.depositAssetId, entry);
      // Volume is counted in 1/100 of a unit; profit per unit per 1.0 price move is 1 quote currency.
      const volume = sizeFromRisk({
        riskMoney: r.riskMoney,
        stopDistance: Math.abs(entry - r.sl),
        valuePerPoint: rate / 100,
        step: num(s.stepVolume, 100),
        min: num(s.minVolume, 100),
        max: num(s.maxVolume, 0) || undefined,
      });
      const rel = (price: number) => Math.max(1, Math.round(Math.abs(price - entry) * SCALE));
      const ev = await send(
        PT.NEW_ORDER,
        {
          ctidTraderAccountId: acc(c),
          symbolId,
          orderType: 1,
          tradeSide: r.side === "buy" ? 1 : 2,
          volume,
          relativeStopLoss: rel(r.sl),
          ...(r.tp !== null ? { relativeTakeProfit: rel(r.tp) } : {}),
          label: "binaryTrades",
          comment: r.comment.slice(0, 100),
        },
        (msg) => msg.payloadType === PT.EXECUTION_EVENT && [EXEC.FILLED, EXEC.PARTIAL].includes(msg.payload?.executionType),
        30_000,
      );
      const pos = ev.position ?? {};
      const lots = num(s.lotSize) > 0 ? volume / num(s.lotSize) : volume / 100;
      return { ref: String(pos.positionId ?? ev.deal?.positionId), size: Number(lots.toFixed(4)), entry: num(pos.price, num(ev.deal?.executionPrice, entry)) };
    }),

  close: (c, t: TradeRef) =>
    session(c, isLive(c), async (send) => {
      const rec = await send(PT.RECONCILE, { ctidTraderAccountId: acc(c) });
      const p = ((rec.position ?? []) as Json[]).find((x) => String(x.positionId) === t.ref);
      if (!p) return { pnl: null, exit: null };
      const ev = await send(
        PT.CLOSE_POSITION,
        { ctidTraderAccountId: acc(c), positionId: Number(t.ref), volume: num(p.tradeData?.volume) },
        (msg) => msg.payloadType === PT.EXECUTION_EVENT && msg.payload?.executionType === EXEC.FILLED,
        30_000,
      );
      return dealResult(ev.deal ? [ev.deal] : []) ?? { pnl: null, exit: null };
    }),

  closedResult: (c, t) =>
    session(c, isLive(c), async (send) => {
      const from = Date.parse(t.opened_at) - 3600_000;
      const r = await send(PT.DEALS_BY_POSITION, { ctidTraderAccountId: acc(c), positionId: Number(t.ref), fromTimestamp: from, toTimestamp: Date.now() });
      return dealResult(r.deal ?? []);
    }),

  candles: (c, symbol, timeframe, count) =>
    session(c, isLive(c), async (send): Promise<Candle[]> => {
      const period = PERIOD[timeframe];
      if (!period) throw new BrokerError(`cTrader has no ${timeframe / 60}-minute candles`);
      const s = findSymbol(await meta(c, send), symbol);
      const to = Date.now();
      const r = await send(PT.TRENDBARS, { ctidTraderAccountId: acc(c), symbolId: num(s.symbolId), period, fromTimestamp: to - (count + 5) * timeframe * 1000, toTimestamp: to, count: Math.min(count, 4000) });
      return ((r.trendbar ?? []) as Json[])
        .map((b) => {
          const low = num(b.low);
          return { epoch: num(b.utcTimestampInMinutes) * 60, open: (low + num(b.deltaOpen)) / SCALE, high: (low + num(b.deltaHigh)) / SCALE, low: low / SCALE, close: (low + num(b.deltaClose)) / SCALE };
        })
        .sort((a, b) => a.epoch - b.epoch);
    }),
};
