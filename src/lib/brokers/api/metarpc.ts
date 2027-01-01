import type { Candle } from "@/lib/strategies/types";
import { call, num } from "@/lib/brokers/api/http";
import { sizeFromRisk } from "@/lib/brokers/api/sizing";
import { matchSymbol } from "@/lib/trading/symbol-match";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * MetaTrader 5 in the cloud, through MetaRPC (https://mrpc.pro, REST API at https://mt5.mrpc.pro, OpenAPI at
 * https://mrpc.pro/openapi/mt5.json). MetaRPC runs the MT5 terminal on its servers (Germany or Singapore) and
 * works with any MT5 broker.
 *
 * You connect your MT5 account once in MetaRPC's own portal (Terminals). binaryTrades only gets your MetaRPC
 * API key and finds those terminals with it, so your MT5 password never passes through binaryTrades.
 * Credentials: { key, terminal_id, host, server }. Every call sends the key in the `APIKey` header and the
 * terminal in the `id` header; replies come as { data, error }.
 */
type Json = Record<string, any>;

/** MetaRPC's MT5 hosts: Germany (default) and Singapore. A terminal answers only on the host it runs on. */
export const METARPC_HOSTS = ["mt5.mrpc.pro", "mt5-sg.mrpc.pro"] as const;

/** MetaRPC API keys look like mrpc_live_… (MetaApi tokens, eyJ…, are a different company's). */
export function looksLikeMetaRpcKey(key: string): boolean {
  return /^mrpc_[A-Za-z0-9_-]{16,}$/.test(key);
}

function keyRejected(key: string): BrokerError {
  return new BrokerError(
    looksLikeMetaRpcKey(key)
      ? "MetaRPC didn't accept this API key (it may have been revoked). Copy a current key from MetaRPC → API keys."
      : "That isn't a MetaRPC API key. Copy the key from MetaRPC → API keys — it starts with mrpc_.",
  );
}

/** The `error` part of a MetaRPC reply, in one line. */
function errorText(e: unknown): string | undefined {
  if (!e || typeof e !== "object") return typeof e === "string" && e ? e : undefined;
  const x = e as Json;
  const parts = [x.errorMessage, x.mqlErrorDescription, x.mqlErrorTradeDescription].filter((p) => typeof p === "string" && p);
  const text = [...new Set(parts)].join(" — ");
  return text || (typeof x.errorCode === "string" && x.errorCode) || undefined;
}

const message = (body: unknown) => errorText((body as Json)?.error) ?? errorText(body);

/** One REST call; returns `data`, or throws the reply's error in words. */
async function rpc<T = Json>(c: ApiCredentials, path: string, params: Record<string, string | number | undefined> = {}, opts: { terminal?: boolean; host?: string } = {}): Promise<T> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const host = opts.host ?? c.host ?? METARPC_HOSTS[0];
  const headers: Record<string, string> = { APIKey: c.key ?? "", Accept: "application/json" };
  if (opts.terminal !== false) headers.id = c.terminal_id ?? "";
  let body: Json;
  try {
    body = await call<Json>(`https://${host}${path}${q.size ? `?${q}` : ""}`, { headers, name: "MetaRPC", message, timeoutMs: 30_000 });
  } catch (error) {
    const m = (error as Error).message;
    if (/HTTP 40[13]|api ?key|unauthori[sz]ed|forbidden/i.test(m)) throw keyRejected(c.key ?? "");
    if (/not connected|syncing|unreachable|terminal.*(not found|stopped)/i.test(m)) {
      throw new BrokerError(`MetaRPC: your MT5 terminal isn't online right now (${m.replace(/^MetaRPC: /, "")}). Check it in MetaRPC → Terminals.`);
    }
    throw error;
  }
  const err = errorText(body?.error);
  if (err) {
    if (/api ?key|unauthori[sz]ed/i.test(err)) throw keyRejected(c.key ?? "");
    throw new BrokerError(`MetaRPC: ${err}`);
  }
  if (body?.data === undefined || body.data === null) throw new BrokerError(`MetaRPC: empty reply from ${path}`);
  return body.data as T;
}

/** Every MT5 terminal on the key, on both hosts. */
async function terminals(key: string): Promise<ApiCredentials[]> {
  const found: ApiCredentials[] = [];
  let rejected: Error | null = null;
  let answered = false;
  for (const host of METARPC_HOSTS) {
    let token = "";
    for (let page = 0; page < 10; page++) {
      let data: Json;
      try {
        data = await rpc({ key }, "/Accounts", { pageSize: 200, pageToken: token }, { terminal: false, host });
      } catch (error) {
        // A host where the account has no terminals (or never deposited, for Singapore) may refuse; the other still counts.
        if (/API key/.test((error as Error).message)) rejected = error as Error;
        break;
      }
      answered = true;
      for (const a of (data.accounts ?? []) as Json[]) {
        const platform = String(a.platform ?? "");
        if (platform && !/5/.test(platform)) continue; // MT4 terminals live on other hosts
        const id = String(a.terminalGuid || a.terminalId || "");
        if (!id || a.stoppedUtc || /stopped|deleted|suspended/i.test(String(a.state ?? ""))) continue;
        if (found.some((f) => f.terminal_id === id)) continue;
        found.push({ key, terminal_id: id, host, server: String(a.server ?? ""), login: String(a.login ?? "") });
      }
      token = String(data.nextPageToken ?? "");
      if (!token) break;
    }
  }
  if (!answered && rejected) throw rejected;
  if (!answered) throw new BrokerError("MetaRPC did not answer. Try again in a minute.");
  return found;
}

async function info(c: ApiCredentials): Promise<AccountInfo> {
  const a = await rpc<Json>(c, "/AccountSummary");
  return {
    login: String(a.accountLogin || c.login || ""),
    server: c.server || String(a.accountCompanyName ?? ""),
    currency: String(a.accountCurrency || "USD"),
    balance: num(a.accountBalance),
    equity: num(a.accountEquity, num(a.accountBalance)),
    is_demo: !String(a.accountTradeMode ?? "").includes("REAL"),
  };
}

const specCache = new Map<string, { at: number; s: Json }>();
async function spec(c: ApiCredentials, symbol: string): Promise<Json> {
  const key = `${c.terminal_id}|${symbol}`;
  const hit = specCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.s;
  const data = await rpc<Json>(c, "/SymbolParamsMany", { symbolName: symbol });
  const rows = (data.symbolInfos ?? []) as Json[];
  const s = rows.find((r) => r.name === symbol) ?? (rows.length === 1 ? rows[0] : undefined);
  if (!s) throw new BrokerError(`${symbol} isn't a symbol on this MT5 account — use the exact name from your MT5 Market Watch (e.g. EURUSDm on Exness)`);
  specCache.set(key, { at: Date.now(), s });
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Symbol names in a MetaRPC reply, whatever its shape: ["EURUSDm"…], { symbols: […] }, [{ name }…], { Symbols: … }. */
export function namesIn(data: unknown, depth = 0): string[] {
  if (depth > 3 || data === null || data === undefined) return [];
  if (Array.isArray(data)) {
    const out: string[] = [];
    for (const x of data) {
      if (typeof x === "string" && x.trim()) out.push(x.trim());
      else if (x && typeof x === "object") {
        const o = x as Json;
        const n = o.name ?? o.Name ?? o.symbol ?? o.Symbol ?? o.symbolName ?? o.SymbolName;
        if (typeof n === "string" && n.trim()) out.push(n.trim());
      }
    }
    return out;
  }
  if (typeof data === "object") {
    for (const [k, v] of Object.entries(data as Json)) {
      if (/symbol|names|list|items/i.test(k) && typeof v === "object") {
        const found = namesIn(v, depth + 1);
        if (found.length) return found;
      }
    }
  }
  return [];
}

/** Every symbol the account can see (cached for an hour): SymbolList, else the paged SymbolParamsMany. */
const symbolCache = new Map<string, { at: number; names: string[] }>();
export async function symbolNames(c: ApiCredentials): Promise<string[]> {
  const key = `${c.terminal_id}`;
  const hit = symbolCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.names;
  let names = namesIn(await rpc<Json>(c, "/SymbolList").catch(() => null));
  if (!names.length) {
    for (let page = 1; page <= 10; page++) {
      const d = await rpc<Json>(c, "/SymbolParamsMany", { itemsPerPage: 1000, pageNumber: page }).catch(() => null);
      const rows = namesIn(d?.symbolInfos ?? d);
      names.push(...rows);
      if (rows.length < 1000) break;
    }
  }
  names = [...new Set(names)];
  if (names.length) symbolCache.set(key, { at: Date.now(), names });
  return names;
}

/**
 * Makes sure MT5 knows the symbol and has it in Market Watch (MT5 only streams prices and downloads history
 * for symbols there). A wrong name gets a clear error with the account's similar names, e.g. XAUUSD → XAUUSDm.
 */
const ready = new Map<string, number>();
export async function prepareSymbol(c: ApiCredentials, symbol: string): Promise<void> {
  const key = `${c.terminal_id}|${symbol}`;
  if (Date.now() - (ready.get(key) ?? 0) < 600_000) return;
  const exist = await rpc<Json>(c, "/SymbolExist", { name: symbol }).catch(() => null);
  if (exist && exist.exists === false) {
    const like = matchSymbol(symbol, await symbolNames(c).catch(() => [])).candidates.slice(0, 5);
    throw new BrokerError(
      `${symbol} isn't a symbol on this MT5 account.${like.length ? ` Similar: ${like.join(", ")} — set the bot's symbol to the right one.` : " Use the exact name from your MT5 Market Watch (on Exness often with an “m”, e.g. XAUUSDm)."}`,
    );
  }
  await rpc(c, "/SymbolSelect", { symbol, select: "true" }).catch(() => undefined);
  ready.set(key, Date.now());
}

const notReady = (m: string) => /HistoryNotReady|still downloading|not synchroni[sz]ed|4066|4073/i.test(m);

const tick = async (c: ApiCredentials, symbol: string) => {
  await prepareSymbol(c, symbol);
  try {
    return await rpc<Json>(c, "/SymbolInfoTick", { symbol });
  } catch (error) {
    // Right after a symbol is added to Market Watch its first price can take a moment.
    await sleep(1500);
    return rpc<Json>(c, "/SymbolInfoTick", { symbol }).catch(() => {
      throw error;
    });
  }
};

/** MT5 trade return codes that mean the request went through. */
const DONE = new Set([10008, 10009, 10010, 10025]);
function checkTrade(r: Json, what: string): void {
  const code = num(r.returnedCode, NaN);
  const text = String(r.returnedStringCode ?? "");
  if (DONE.has(code) || /DONE|PLACED|NO_CHANGES/.test(text)) return;
  throw new BrokerError(`MT5 refused the ${what}: ${r.returnedCodeDescription || text || `code ${r.returnedCode}`}`);
}

const positionsOf = async (c: ApiCredentials) => ((await rpc<Json>(c, "/OpenedOrders")).positionInfos ?? []) as Json[];
const posRef = (p: Json) => String(p.ticket || p.identifier || "");

async function resultOf(c: ApiCredentials, t: TradeRef) {
  const opened = Date.parse(t.opened_at) || Date.now();
  const window = {
    positionOpenTimeFromUtc: new Date(opened - 86_400_000).toISOString(),
    positionOpenTimeToUtc: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const base = { sortType: "AH_POSITION_CLOSE_TIME_DESC", pageSize: 500 };
  const data = await rpc<Json>(c, "/PositionsHistory", { ...base, ...window }).catch(() => rpc<Json>(c, "/PositionsHistory", base));
  const p = ((data.historyPositions ?? []) as Json[]).find((h) => String(h.positionTicket) === t.ref);
  if (!p) return null;
  return { pnl: num(p.profit) + num(p.commission) + num(p.swap) + num(p.fee), exit: num(p.closePrice, NaN) || null };
}

/** MQL5 ENUM_TIMEFRAMES for a timeframe in seconds. */
export function mt5Timeframe(seconds: number): number {
  const m = Math.round(seconds / 60);
  if (m < 60) return m; // M1..M30 are their minutes
  if (m < 1440 && m % 60 === 0) return 16384 + m / 60; // H1 = 16385 … H12 = 16396
  if (m === 1440) return 16408;
  if (m === 10080) return 32769;
  throw new BrokerError(`MetaRPC: no MT5 timeframe for ${seconds}s`);
}

export const metarpc: BrokerAdapter = {
  kind: "metarpc",
  name: "MetaTrader 5 (MetaRPC)",
  sizeUnit: "lots",

  symbols: (c) => symbolNames(c),

  async discover(c) {
    const key = (c.key ?? "").trim();
    const found = await terminals(key);
    if (!found.length) {
      throw new BrokerError(
        "This MetaRPC key has no MT5 terminal running. In MetaRPC open Terminals, connect your MT5 account (login, password, server), wait until it shows Connected, then try again.",
      );
    }
    return found;
  },

  account: info,

  async snapshot(c) {
    const [account, rows] = await Promise.all([info(c), positionsOf(c)]);
    const positions: BrokerPosition[] = rows.map((p) => ({
      ref: posRef(p),
      symbol: String(p.symbol),
      side: String(p.type).includes("SELL") ? "sell" : "buy",
      size: num(p.volume),
      entry: num(p.priceOpen),
      current: num(p.priceCurrent, NaN) || null,
      pnl: num(p.profit) + num(p.swap) + num(p.positionCommission),
      sl: num(p.stopLoss) || null,
      tp: num(p.takeProfit) || null,
    }));
    return { account, positions };
  },

  async price(c, symbol) {
    const q = await tick(c, symbol);
    return (num(q.bid) + num(q.ask)) / 2;
  },

  async open(c, r) {
    const [s, q] = await Promise.all([spec(c, r.symbol), tick(c, r.symbol)]);
    const entry = r.side === "buy" ? num(q.ask) : num(q.bid);
    const tickSize = num(s.tradeTickSize, num(s.point, 0.00001)) || 0.00001;
    const volume = sizeFromRisk({
      riskMoney: r.riskMoney,
      stopDistance: Math.abs(entry - r.sl),
      valuePerPoint: (num(s.tradeTickValueLoss) || num(s.tradeTickValue)) / tickSize,
      step: num(s.volumeStep, 0.01) || 0.01,
      min: num(s.volumeMin, 0.01) || 0.01,
      max: num(s.volumeMax, 0) || undefined,
    });
    const digits = num(s.digits, 5);
    const round = (p: number) => Number(p.toFixed(digits));
    const comment = r.comment.slice(0, 26);
    const res = await rpc<Json>(c, "/OrderSend", {
      symbol: r.symbol,
      operation: r.side === "buy" ? "TMT5_ORDER_TYPE_BUY" : "TMT5_ORDER_TYPE_SELL",
      volume,
      stopLoss: round(r.sl),
      takeProfit: r.tp !== null ? round(r.tp) : undefined,
      comment,
      expertId: r.magic,
      slippage: 20,
    });
    checkTrade(res, "order");
    // The position's ticket is normally the opening order's; confirm it so the minute sync can follow the trade.
    const order = String(res.order || "");
    let ref = order;
    const open = await positionsOf(c).catch(() => [] as Json[]);
    const match =
      open.find((p) => order && (String(p.identifier) === order || String(p.ticket) === order)) ??
      open.find((p) => p.symbol === r.symbol && String(p.comment ?? "") === comment);
    if (match) ref = posRef(match);
    if (!ref) throw new BrokerError("MT5 did not return a ticket for the order");
    return { ref, size: volume, entry: num(res.price, NaN) || entry };
  },

  async close(c, t: TradeRef) {
    const res = await rpc<Json>(c, "/OrderClose", { ticket: t.ref, volume: t.size, slippage: 20 });
    checkTrade(res, "close");
    await new Promise((r) => setTimeout(r, 800));
    return (await resultOf(c, t).catch(() => null)) ?? { pnl: null, exit: null };
  },

  closedResult: (c, t) => resultOf(c, t),

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    await prepareSymbol(c, symbol);
    const query = { symbol, timeframe: mt5Timeframe(timeframe), maxBars: Math.min(Math.max(count, 1), 5000) };
    let data: Json | null = null;
    // The first request for a symbol makes MT5 download its history from the broker: wait for it a little.
    for (let attempt = 0; attempt < 4 && !data; attempt++) {
      try {
        data = await rpc<Json>(c, "/PriceHistory", query);
      } catch (error) {
        if (!notReady((error as Error).message)) throw error;
        if (attempt === 3) {
          throw new BrokerError(`MT5 is still downloading ${symbol} price history from the broker (normal the first time a symbol is used). The bot tries again on the next candle.`);
        }
        await sleep(2500);
      }
    }
    if (!data) return [];
    const seen = new Set<number>();
    const out: Candle[] = [];
    for (const b of (data.bars ?? []) as Json[]) {
      let epoch = num(b.timeUtc) || num(b.time);
      if (epoch > 1e12) epoch = Math.floor(epoch / 1000);
      if (!epoch || seen.has(epoch)) continue;
      seen.add(epoch);
      out.push({ epoch, open: num(b.open), high: num(b.high), low: num(b.low), close: num(b.close) });
    }
    return out.sort((a, b) => a.epoch - b.epoch).slice(-count);
  },
};
