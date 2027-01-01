import type { Candle } from "@/lib/strategies/types";
import { call, num, tfLabel } from "@/lib/brokers/api/http";
import { sizeFromRisk } from "@/lib/brokers/api/sizing";
import { BrokerError, type AccountInfo, type ApiCredentials, type BrokerAdapter, type BrokerPosition, type TradeRef } from "@/lib/brokers/api/types";

/**
 * TradeLocker REST API (https://public-api.tradelocker.com), used by many prop firms and brokers.
 * Credentials: { email, password, server, env: "demo" | "live", account_id, acc_num }. TradeLocker has
 * no API keys, so the login is stored encrypted and used to fetch short-lived tokens.
 * Sizes are lots. Endpoints follow TradeLocker's official Python client (tradelocker 0.56).
 */
type Json = Record<string, any>;

const base = (c: ApiCredentials) => `https://${c.env === "live" ? "live" : "demo"}.tradelocker.com/backend-api`;
const message = (b: unknown) => {
  const x = b as Json;
  return typeof x?.errmsg === "string" ? x.errmsg : typeof x?.message === "string" ? x.message : undefined;
};

const tokens = new Map<string, { access: string; at: number }>();

async function token(c: ApiCredentials, fresh = false): Promise<string> {
  const key = `${c.env}|${c.server}|${c.email}`;
  const hit = tokens.get(key);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60_000) return hit.access;
  const r = await call<Json>(`${base(c)}/auth/jwt/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: c.email, password: c.password, server: c.server }),
    name: "TradeLocker",
    message,
  });
  if (!r.accessToken) throw new BrokerError("TradeLocker did not accept this email, password and server");
  tokens.set(key, { access: String(r.accessToken), at: Date.now() });
  return String(r.accessToken);
}

async function api<T = Json>(c: ApiCredentials, path: string, init: RequestInit & { accNum?: boolean } = {}, retried = false): Promise<T> {
  const { accNum = true, ...rest } = init;
  try {
    return await call<T>(base(c) + path, {
      ...rest,
      name: "TradeLocker",
      message,
      headers: {
        Authorization: `Bearer ${await token(c, retried)}`,
        "Content-Type": "application/json",
        ...(accNum && c.acc_num ? { accNum: c.acc_num } : {}),
        ...(process.env.TRADELOCKER_DEVELOPER_KEY ? { "developer-api-key": process.env.TRADELOCKER_DEVELOPER_KEY } : {}),
        ...(rest.headers ?? {}),
      },
    });
  } catch (error) {
    if (!retried && /401|unauthor/i.test((error as Error).message)) return api<T>(c, path, init, true);
    throw error;
  }
}

const accPath = (c: ApiCredentials) => `/trade/accounts/${encodeURIComponent(c.account_id ?? "")}`;

/** TradeLocker sends rows as arrays; /trade/config says which column is which. */
const configCache = new Map<string, { at: number; cfg: Json }>();
async function columns(c: ApiCredentials, object: string): Promise<string[]> {
  const key = `${c.env}|${c.server}`;
  let hit = configCache.get(key);
  if (!hit || Date.now() - hit.at > 86400_000) {
    hit = { at: Date.now(), cfg: (await api<Json>(c, "/trade/config")).d ?? {} };
    configCache.set(key, hit);
  }
  return ((hit.cfg[object]?.columns ?? []) as Json[]).map((x) => String(x.id));
}
const rows = (cols: string[], data: unknown[][]) => data.map((r) => Object.fromEntries(cols.map((k, i) => [k, r[i]])) as Json);

interface Inst {
  id: string;
  name: string;
  tradeRoute: string;
  infoRoute: string;
}
const instCache = new Map<string, { at: number; list: Inst[] }>();

async function instruments(c: ApiCredentials): Promise<Inst[]> {
  const key = `${c.env}|${c.account_id}`;
  const hit = instCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return hit.list;
  const r = await api<Json>(c, `${accPath(c)}/instruments`);
  const list: Inst[] = ((r.d?.instruments ?? []) as Json[]).map((i) => {
    const routes = (i.routes ?? []) as Json[];
    return {
      id: String(i.tradableInstrumentId),
      name: String(i.name),
      tradeRoute: String(routes.find((x) => x.type === "TRADE")?.id ?? ""),
      infoRoute: String(routes.find((x) => x.type === "INFO")?.id ?? ""),
    };
  });
  instCache.set(key, { at: Date.now(), list });
  return list;
}

async function inst(c: ApiCredentials, symbol: string): Promise<Inst> {
  const list = await instruments(c);
  const i = list.find((x) => x.name === symbol) ?? list.find((x) => x.name.toUpperCase() === symbol.toUpperCase()) ?? list.find((x) => x.id === symbol);
  if (!i) throw new BrokerError(`TradeLocker has no instrument called ${symbol} on this account`);
  return i;
}

const nameOf = async (c: ApiCredentials, id: unknown) => (await instruments(c)).find((x) => x.id === String(id))?.name ?? String(id);

async function quote(c: ApiCredentials, i: Inst) {
  const r = await api<Json>(c, `/trade/quotes?tradableInstrumentId=${i.id}&routeId=${i.infoRoute}`);
  const bid = num(r.d?.bp), ask = num(r.d?.ap);
  if (!(bid > 0 && ask > 0)) throw new BrokerError(`TradeLocker has no price for ${i.name} right now (market closed?)`);
  return { bid, ask, mid: (bid + ask) / 2 };
}

/** First number found under any of these names (TradeLocker's field names vary by server). */
const pick = (o: Json, names: string[]) => {
  for (const n of names) if (o[n] !== undefined && o[n] !== null && Number.isFinite(Number(o[n]))) return Number(o[n]);
  return NaN;
};

async function info(c: ApiCredentials): Promise<AccountInfo> {
  const [r, cols, all] = await Promise.all([
    api<Json>(c, `${accPath(c)}/state`),
    columns(c, "accountDetailsConfig"),
    api<Json>(c, "/auth/jwt/all-accounts", { accNum: false }).catch(() => ({}) as Json),
  ]);
  const s = Object.fromEntries(cols.map((k, i) => [k, r.d?.accountDetailsData?.[i]])) as Json;
  const me = ((all.accounts ?? []) as Json[]).find((a) => String(a.id) === c.account_id);
  return {
    login: c.account_id ?? "",
    server: c.server ?? "TradeLocker",
    currency: String(me?.currency ?? "USD"),
    balance: num(s.balance),
    equity: num(s.projectedBalance, num(s.balance) + num(s.openNetPnL)),
    is_demo: c.env !== "live",
  };
}

async function openPositions(c: ApiCredentials): Promise<Json[]> {
  const [r, cols] = await Promise.all([api<Json>(c, `${accPath(c)}/positions`), columns(c, "positionsConfig")]);
  return rows(cols, r.d?.positions ?? []);
}

/** Lots for a risk: contract size × the quote currency's value in the account currency. Forex and metals. */
function valuePerLot(name: string, details: Json, price: number, accountCcy: string): number {
  const contract = pick(details, ["contractSize", "lotSize", "contractMultiplier"]);
  if (!(contract > 0)) throw new BrokerError(`TradeLocker did not give a contract size for ${name}, so binaryTrades can't size the trade`);
  const clean = name.replace(/[^A-Z]/gi, "").toUpperCase();
  const quoteCcy = String(details.quotingCurrency ?? details.quoteCurrency ?? (clean.length >= 6 ? clean.slice(3, 6) : "")).toUpperCase();
  const baseCcy = String(details.baseCurrency ?? (clean.length >= 6 ? clean.slice(0, 3) : "")).toUpperCase();
  const acct = accountCcy.toUpperCase();
  if (quoteCcy === acct) return contract;
  if (baseCcy === acct && price > 0) return contract / price;
  throw new BrokerError(`binaryTrades can size ${name} on TradeLocker only when its price is in ${acct} or it starts with ${acct} (like EURUSD, XAUUSD, USDJPY)`);
}

export const tradelocker: BrokerAdapter = {
  kind: "tradelocker",
  name: "TradeLocker",
  sizeUnit: "lots",

  symbols: async (c) => (await instruments(c)).map((i) => i.name),

  async discover(c) {
    const r = await api<Json>(c, "/auth/jwt/all-accounts", { accNum: false });
    const list = (r.accounts ?? []) as Json[];
    if (!list.length) throw new BrokerError("TradeLocker: no accounts on this login");
    return list.map((a) => ({ ...c, account_id: String(a.id), acc_num: String(a.accNum) }));
  },

  account: info,

  async snapshot(c) {
    const [account, list] = await Promise.all([info(c), openPositions(c)]);
    const positions: BrokerPosition[] = [];
    for (const p of list) {
      positions.push({
        ref: String(p.id),
        symbol: await nameOf(c, p.tradableInstrumentId),
        side: String(p.side).toLowerCase() === "sell" ? "sell" : "buy",
        size: num(p.qty),
        entry: num(p.avgPrice),
        current: null,
        pnl: num(p.unrealizedPl),
        sl: null,
        tp: null,
      });
    }
    return { account, positions };
  },

  price: async (c, symbol) => (await quote(c, await inst(c, symbol))).mid,

  async open(c, r) {
    const i = await inst(c, r.symbol);
    const [q, d, account] = await Promise.all([
      quote(c, i),
      api<Json>(c, `/trade/instruments/${i.id}?routeId=${i.tradeRoute || i.infoRoute}`).then((x) => (x.d ?? {}) as Json),
      info(c),
    ]);
    const entry = r.side === "buy" ? q.ask : q.bid;
    const lots = sizeFromRisk({
      riskMoney: r.riskMoney,
      stopDistance: Math.abs(entry - r.sl),
      valuePerPoint: valuePerLot(i.name, d, entry, account.currency),
      step: pick(d, ["lotStep", "qtyStep", "volumeStep"]) || 0.01,
      min: pick(d, ["minOrderSize", "minLot", "minQty"]) || 0.01,
      max: pick(d, ["maxOrderSize", "maxLot", "maxQty"]) || undefined,
    });
    const res = await api<Json>(c, `${accPath(c)}/orders`, {
      method: "POST",
      body: JSON.stringify({
        qty: String(lots),
        routeId: i.tradeRoute,
        side: r.side,
        validity: "IOC",
        tradableInstrumentId: i.id,
        type: "market",
        stopLoss: r.sl,
        stopLossType: "absolute",
        ...(r.tp !== null ? { takeProfit: r.tp, takeProfitType: "absolute" } : {}),
        strategyId: r.comment.slice(0, 31),
      }),
    });
    const orderId = res.d?.orderId;
    if (!orderId) throw new BrokerError(`TradeLocker refused the order: ${message(res) ?? JSON.stringify(res).slice(0, 160)}`);
    // The order turns into a position; find its id in the order history.
    let ref = "";
    for (let k = 0; k < 4 && !ref; k++) {
      await new Promise((x) => setTimeout(x, 500));
      const [h, cols] = await Promise.all([api<Json>(c, `${accPath(c)}/ordersHistory`), columns(c, "ordersHistoryConfig").catch(() => columns(c, "ordersConfig"))]);
      const o = rows(cols, h.d?.ordersHistory ?? h.d?.orders ?? []).find((x) => String(x.id) === String(orderId));
      if (o && String(o.status).toLowerCase() === "rejected") throw new BrokerError("TradeLocker rejected the order");
      if (o?.positionId && String(o.positionId) !== "0") ref = String(o.positionId);
    }
    if (!ref) throw new BrokerError(`TradeLocker took order ${orderId} but binaryTrades could not find its position — check TradeLocker`);
    return { ref, size: lots, entry };
  },

  async close(c, t: TradeRef) {
    const r = await api<Json>(c, `/trade/positions/${encodeURIComponent(t.ref)}`, { method: "DELETE", body: JSON.stringify({ qty: "0" }) });
    if (r.s && r.s !== "ok") throw new BrokerError(`TradeLocker could not close position ${t.ref}`);
    // TradeLocker has no per-position result; the engine keeps the last profit it saw.
    return { pnl: null, exit: null };
  },

  async closedResult(c, t) {
    const open = (await openPositions(c)).some((p) => String(p.id) === t.ref);
    return open ? null : { pnl: null, exit: null };
  },

  async candles(c, symbol, timeframe, count): Promise<Candle[]> {
    const i = await inst(c, symbol);
    const to = Date.now();
    const from = to - (count + 5) * timeframe * 1000;
    const r = await api<Json>(c, `/trade/history?tradableInstrumentId=${i.id}&routeId=${i.infoRoute}&resolution=${tfLabel(timeframe)}&from=${from}&to=${to}`);
    return ((r.d?.barDetails ?? []) as Json[]).map((b) => ({ epoch: Math.floor(num(b.t) / 1000), open: num(b.o), high: num(b.h), low: num(b.l), close: num(b.c) }));
  },
};
