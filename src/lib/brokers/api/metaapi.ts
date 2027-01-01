import { randomBytes } from "node:crypto";

import type { Candle } from "@/lib/strategies/types";
import { call, num, tfLabel } from "@/lib/brokers/api/http";
import { sizeFromRisk } from "@/lib/brokers/api/sizing";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * MetaTrader 5 in the cloud, through MetaApi (https://metaapi.cloud/docs/client/restApi/). MetaApi runs the
 * MT5 terminal on its servers, so nothing has to stay open on your computer, and it works with any MT5
 * broker (Exness, Deriv MT5, IC Markets, ...).
 *
 * Connecting sends your MT5 login, password and server to MetaApi once, to create the cloud account;
 * binaryTrades keeps only MetaApi's account id. Credentials: { token?, account_id, region }. The token
 * is the user's own MetaApi token, or the site's (METAAPI_TOKEN) when the owner provides one.
 */
type Json = Record<string, any>;

const PROVISIONING = "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";

/** MetaApi API tokens are JWTs: three dot-separated parts, starting "eyJ", several hundred characters long. */
export function looksLikeMetaApiToken(token: string): boolean {
  return /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(token) && token.length > 100;
}

/** MetaApi's "invalid auth-token" reply, in words that say what to do. */
function tokenRejected(token: string): BrokerError {
  return new BrokerError(
    looksLikeMetaApiToken(token)
      ? "MetaApi didn't accept this API token (it may have expired or been revoked). Generate a new token at app.metaapi.cloud and paste the whole token."
      : "That isn't a MetaApi API token. Copy the long API token from app.metaapi.cloud (it starts with eyJ and is several hundred characters) — not your MetaApi password, email or account ID.",
  );
}

export function metaApiToken(c: ApiCredentials): string {
  const token = c.token || process.env.METAAPI_TOKEN || "";
  if (!token) throw new BrokerError("MetaApi: no API token (add your MetaApi token, or the site owner sets METAAPI_TOKEN)");
  return token;
}

const message = (b: unknown) => {
  const x = b as Json;
  const details = Array.isArray(x?.details) ? x.details.map((d: Json) => d.message ?? d).join("; ") : "";
  return x?.message ? `${x.message}${details ? ` (${details})` : ""}` : undefined;
};

let domainCache: { at: number; domain: string } | null = null;

async function domain(token: string): Promise<string> {
  if (domainCache && Date.now() - domainCache.at < 600_000) return domainCache.domain;
  const r = await call<{ domain: string }>(`${PROVISIONING}/users/current/servers/mt-client-api`, { headers: { "auth-token": token }, name: "MetaApi", message });
  domainCache = { at: Date.now(), domain: r.domain || "agiliumtrade.ai" };
  return domainCache.domain;
}

async function client<T = Json>(c: ApiCredentials, path: string, init: RequestInit = {}, service = "mt-client-api-v1"): Promise<T> {
  const token = metaApiToken(c);
  const base = `https://${service}.${c.region}.${await domain(token)}/users/current/accounts/${encodeURIComponent(c.account_id ?? "")}`;
  try {
    return await call<T>(base + path, {
      ...init,
      name: "MetaApi",
      headers: { "auth-token": token, "Content-Type": "application/json", ...(init.headers ?? {}) },
      message,
      timeoutMs: 30_000,
    });
  } catch (error) {
    const m = (error as Error).message;
    if (/not connected|not synchroni[sz]ed|NotConnected|deploy/i.test(m)) {
      throw new BrokerError("MetaApi is still connecting to your MT5 broker. This takes a few minutes after connecting; trades start once it's online.");
    }
    throw error;
  }
}

/**
 * Creates the cloud MT5 account at MetaApi and waits until it has a region. Returns credentials to store
 * (without the MT5 password, which only MetaApi keeps).
 */
export async function createMetaApiAccount(input: { token?: string; login: string; password: string; server: string; name: string }): Promise<ApiCredentials> {
  const token = metaApiToken({ token: input.token ?? "" });
  const txn = randomBytes(16).toString("hex");
  const body = JSON.stringify({
    name: input.name.slice(0, 60),
    login: input.login,
    password: input.password,
    server: input.server,
    platform: "mt5",
    magic: 0,
    manualTrades: false,
    application: "MetaApi",
    keywords: ["binaryTrades"],
  });
  let created: Json | null = null;
  for (let attempt = 0; attempt < 6 && !created; attempt++) {
    const res = await fetch(`${PROVISIONING}/users/current/accounts`, {
      method: "POST",
      headers: { "auth-token": token, "transaction-id": txn, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(30_000),
    }).catch((e: Error) => {
      throw new BrokerError(`MetaApi did not answer (${e.message})`);
    });
    const data = (await res.json().catch(() => ({}))) as Json;
    if (res.status === 202) {
      // MetaApi is checking the server name; ask again with the same transaction id.
      const wait = Math.min(10, Math.max(1, Number(res.headers.get("retry-after")) || 3));
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (res.status === 401 || /invalid auth-token/i.test(message(data) ?? "")) throw tokenRejected(token);
    if (!res.ok) throw new BrokerError(`MetaApi: ${message(data) ?? `HTTP ${res.status}`}`);
    created = data;
  }
  if (!created?.id) throw new BrokerError("MetaApi is still checking this MT5 server. Try again in a minute.");
  const acc = await call<Json>(`${PROVISIONING}/users/current/accounts/${encodeURIComponent(created.id)}`, { headers: { "auth-token": token }, name: "MetaApi", message });
  return { ...(input.token ? { token: input.token } : {}), account_id: String(created.id), region: String(acc.region ?? "new-york") };
}

/** Removes the cloud account at MetaApi when the user disconnects it (stops MetaApi's billing for it). */
export async function deleteMetaApiAccount(c: ApiCredentials): Promise<void> {
  await call(`${PROVISIONING}/users/current/accounts/${encodeURIComponent(c.account_id ?? "")}`, {
    method: "DELETE",
    headers: { "auth-token": metaApiToken(c) },
    name: "MetaApi",
    message,
  }).catch(() => undefined);
}

async function info(c: ApiCredentials): Promise<AccountInfo> {
  const a = await client<Json>(c, "/account-information");
  return {
    login: String(a.login ?? ""),
    server: String(a.server ?? a.broker ?? ""),
    currency: String(a.currency ?? "USD"),
    balance: num(a.balance),
    equity: num(a.equity, num(a.balance)),
    is_demo: String(a.type ?? "").includes("DEMO") || String(a.type ?? "").includes("CONTEST"),
  };
}

const specCache = new Map<string, { at: number; s: Json }>();
async function spec(c: ApiCredentials, symbol: string): Promise<Json> {
  const key = `${c.account_id}|${symbol}`;
  const hit = specCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.s;
  const s = await client<Json>(c, `/symbols/${encodeURIComponent(symbol)}/specification`).catch((e: Error) => {
    throw new BrokerError(`${e.message} — check that ${symbol} is the exact symbol name in your MT5 Market Watch (e.g. EURUSDm on Exness)`);
  });
  specCache.set(key, { at: Date.now(), s });
  return s;
}

const quote = (c: ApiCredentials, symbol: string) => client<Json>(c, `/symbols/${encodeURIComponent(symbol)}/current-price`);
const OK = ["ERR_NO_ERROR", "TRADE_RETCODE_PLACED", "TRADE_RETCODE_DONE", "TRADE_RETCODE_DONE_PARTIAL", "TRADE_RETCODE_NO_CHANGES"];

async function trade(c: ApiCredentials, body: Json): Promise<Json> {
  const r = await client<Json>(c, "/trade", { method: "POST", body: JSON.stringify(body) });
  if (!OK.includes(String(r.stringCode))) throw new BrokerError(`MT5 refused the order: ${r.message ?? r.stringCode}`);
  return r;
}

async function resultOf(c: ApiCredentials, positionId: string) {
  const deals = await client<Json[]>(c, `/history-deals/position/${encodeURIComponent(positionId)}`);
  const out = deals.filter((d) => String(d.entryType).includes("OUT"));
  if (!out.length) return null;
  const pnl = deals.reduce((s, d) => s + num(d.profit) + num(d.commission) + num(d.swap), 0);
  return { pnl, exit: num(out.at(-1)!.price, NaN) || null };
}

export const metaapi: BrokerAdapter = {
  kind: "metaapi",
  name: "MetaTrader 5 (cloud)",
  sizeUnit: "lots",

  async symbols(c) {
    // MetaApi lists them as plain names: ["EURUSDm", "XAUUSDm", …].
    const r = await client<unknown>(c, "/symbols");
    return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
  },

  account: info,

  async snapshot(c) {
    const [account, rows] = await Promise.all([info(c), client<Json[]>(c, "/positions")]);
    const positions: BrokerPosition[] = rows.map((p) => ({
      ref: String(p.id),
      symbol: String(p.symbol),
      side: String(p.type).includes("SELL") ? "sell" : "buy",
      size: num(p.volume),
      entry: num(p.openPrice),
      current: num(p.currentPrice, NaN) || null,
      pnl: num(p.profit) + num(p.swap) + num(p.commission),
      sl: num(p.stopLoss) || null,
      tp: num(p.takeProfit) || null,
    }));
    return { account, positions };
  },

  async price(c, symbol) {
    const q = await quote(c, symbol);
    return (num(q.bid) + num(q.ask)) / 2;
  },

  async open(c, r) {
    const [s, q] = await Promise.all([spec(c, r.symbol), quote(c, r.symbol)]);
    const entry = r.side === "buy" ? num(q.ask) : num(q.bid);
    const tick = num(s.tickSize, num(s.point, 0.00001));
    const volume = sizeFromRisk({
      riskMoney: r.riskMoney,
      stopDistance: Math.abs(entry - r.sl),
      valuePerPoint: num(q.lossTickValue, num(q.profitTickValue)) / tick,
      step: num(s.volumeStep, 0.01),
      min: num(s.minVolume, 0.01),
      max: num(s.maxVolume, 0) || undefined,
    });
    const digits = num(s.digits, 5);
    const round = (p: number) => Number(p.toFixed(digits));
    const res = await trade(c, {
      actionType: r.side === "buy" ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL",
      symbol: r.symbol,
      volume,
      stopLoss: round(r.sl),
      ...(r.tp !== null ? { takeProfit: round(r.tp) } : {}),
      comment: r.comment.slice(0, 26),
      magic: r.magic,
    });
    const ref = String(res.positionId ?? res.orderId ?? "");
    if (!ref) throw new BrokerError("MT5 did not return a position id");
    return { ref, size: volume, entry };
  },

  async close(c, t: TradeRef) {
    await trade(c, { actionType: "POSITION_CLOSE_ID", positionId: t.ref });
    await new Promise((r) => setTimeout(r, 800));
    return (await resultOf(c, t.ref).catch(() => null)) ?? { pnl: null, exit: null };
  },

  closedResult: (c, t) => resultOf(c, t.ref),

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    const out: Candle[] = [];
    let start: string | undefined;
    while (out.length < count) {
      const q = new URLSearchParams({ limit: String(Math.min(1000, count - out.length)), ...(start ? { startTime: start } : {}) });
      const rows = await client<Json[]>(c, `/historical-market-data/symbols/${encodeURIComponent(symbol)}/timeframes/${tfLabel(timeframe)}/candles?${q}`, {}, "mt-market-data-client-api-v1");
      if (!rows.length) break;
      const bars = rows.map((k) => ({ epoch: Math.floor(Date.parse(k.time) / 1000), open: num(k.open), high: num(k.high), low: num(k.low), close: num(k.close) }));
      out.push(...bars);
      const oldest = Math.min(...bars.map((b) => b.epoch));
      start = new Date((oldest - 1) * 1000).toISOString();
      if (rows.length < 1000) break;
    }
    const seen = new Set<number>();
    return out.filter((k) => !seen.has(k.epoch) && seen.add(k.epoch)).sort((a, b) => a.epoch - b.epoch);
  },
};
