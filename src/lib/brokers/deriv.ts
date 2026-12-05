import "server-only";

import WebSocket from "ws";
import { pageByTime } from "@/lib/candle-pages";

/**
 * Deriv API client for Deriv's current platform (https://developers.deriv.com).
 *
 * Authenticated work goes through a Personal Access Token (PAT) plus the
 * App ID of the user's registered Deriv app:
 *
 *   1. REST  GET  /trading/v1/options/accounts            → the user's Options accounts (demo / real)
 *   2. REST  POST /trading/v1/options/accounts/{id}/otp   → one-time WebSocket URL for that account
 *   3. WS    the OTP URL → buy / sell / portfolio / proposal_open_contract, scoped to that account
 *
 * Market data uses the public WebSocket (no token). Trading uses Multiplier
 * contracts (MULTUP / MULTDOWN), which support stop-loss and take-profit amounts.
 * The legacy wss://ws.derivws.com/websockets/v3 endpoint no longer accepts
 * connections from cloud hosts (Cloudflare 520), so it is not used.
 */

const DEFAULT_PUBLIC_APP_ID = "1089"; // only used for public market data when DERIV_APP_ID is unset

function apiBase(): string {
  return (process.env.DERIV_API_URL ?? "https://api.derivws.com").replace(/\/$/, "");
}

function publicEndpoint(): string {
  const base = apiBase().replace(/^http/, "ws");
  return `${base}/trading/v1/options/ws/public?app_id=${process.env.DERIV_APP_ID ?? DEFAULT_PUBLIC_APP_ID}`;
}

export interface DerivCredentials {
  /** Personal Access Token. */
  token: string;
  /** App ID of the user's registered Deriv app (Deriv-App-ID header). */
  appId: string;
  /** Options account to trade on, e.g. "DOT90004580". */
  accountId: string;
}

export class DerivError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    /** The request field Deriv objected to, when it says (e.g. "stop_loss"). */
    readonly field?: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

async function rest<T>(path: string, auth: { token: string; appId: string }, method: "GET" | "POST" = "GET"): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${auth.token}`,
        "Deriv-App-ID": auth.appId,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
  } catch (error) {
    throw new DerivError(`Could not reach Deriv: ${(error as Error).message}`);
  }
  const body = (await res.json().catch(() => ({}))) as { data?: unknown; errors?: Array<{ message?: string; code?: string }> };
  if (!res.ok) {
    const err = body.errors?.[0];
    throw new DerivError(err?.message ?? `Deriv returned HTTP ${res.status}`, err?.code ?? String(res.status));
  }
  return body.data as T;
}

class DerivSession {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      let msg: Json;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const id = msg.req_id as number | undefined;
      const waiter = id !== undefined ? this.pending.get(id) : undefined;
      if (!waiter) return;
      this.pending.delete(id!);
      const error = msg.error as { message?: string; code?: string; details?: { field?: string } } | undefined;
      if (error) waiter.reject(new DerivError(error.message ?? "Deriv API error", error.code, error.details?.field));
      else waiter.resolve(msg);
    });
    const failAll = (err: Error) => {
      for (const w of this.pending.values()) w.reject(err);
      this.pending.clear();
    };
    ws.on("close", () => failAll(new DerivError("Deriv connection closed")));
    ws.on("error", (e) => failAll(new DerivError(`Deriv connection error: ${e.message}`)));
  }

  send<T = Json>(request: Json, timeoutMs = 15000): Promise<T> {
    const req_id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req_id);
        reject(new DerivError(`Deriv request timed out: ${Object.keys(request)[0]}`));
      }, timeoutMs);
      this.pending.set(req_id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ ...request, req_id }));
    });
  }
}

/** Run requests on a WebSocket scoped to one account (via a fresh OTP), or on the public feed when `cred` is null. */
export async function withDeriv<T>(cred: DerivCredentials | null, fn: (s: DerivSession) => Promise<T>): Promise<T> {
  const url = cred
    ? (await rest<{ url: string }>(`/trading/v1/options/accounts/${encodeURIComponent(cred.accountId)}/otp`, cred, "POST")).url
    : publicEndpoint();
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DerivError("Could not reach Deriv (timeout)")), 10000);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (e) => {
      clearTimeout(timer);
      reject(new DerivError(`Could not reach Deriv: ${e.message}`));
    });
  });
  const session = new DerivSession(ws);
  try {
    return await fn(session);
  } finally {
    ws.close();
  }
}

// ---------------------------------------------------------------------------
// Account

export interface DerivAccountInfo {
  account_id: string;
  account_type: "demo" | "real";
  balance: number;
  currency: string;
  status: string;
}

/** The user's Options trading accounts (demo and real) for this token + app. */
export async function derivAccounts(token: string, appId: string): Promise<DerivAccountInfo[]> {
  const data = await rest<Json[]>("/trading/v1/options/accounts", { token, appId });
  return (data ?? []).map((a) => ({
    account_id: String(a.account_id),
    account_type: a.account_type === "real" ? "real" : "demo",
    balance: Number(a.balance ?? 0),
    currency: String(a.currency || "USD"),
    status: String(a.status ?? "active"),
  }));
}

export interface DerivOpenContract {
  contract_id: string;
  symbol: string;
  side: "buy" | "sell";
  stake: number;
  profit: number;
  entry_spot: number | null;
  current_spot: number | null;
  is_sold: boolean;
  sell_price: number | null;
  exit_spot: number | null;
  /** Deriv's commission on the contract, already included in profit. */
  commission: number | null;
}

function toOpenContract(poc: Json): DerivOpenContract {
  return {
    contract_id: String(poc.contract_id),
    symbol: String(poc.underlying_symbol ?? poc.underlying ?? ""),
    side: poc.contract_type === "MULTDOWN" ? "sell" : "buy",
    stake: Number(poc.buy_price ?? 0),
    profit: Number(poc.profit ?? 0),
    entry_spot: poc.entry_spot != null ? Number(poc.entry_spot) : null,
    current_spot: poc.current_spot != null ? Number(poc.current_spot) : null,
    is_sold: Boolean(poc.is_sold),
    sell_price: poc.sell_price != null ? Number(poc.sell_price) : null,
    exit_spot: poc.exit_tick != null ? Number(poc.exit_tick) : poc.exit_spot != null ? Number(poc.exit_spot) : null,
    commission: poc.commission != null ? Number(poc.commission) : null,
  };
}

/** Balance plus every open Multiplier contract with live profit. */
export async function derivSnapshot(
  cred: DerivCredentials,
  trackedContractIds: string[],
): Promise<{ balance: number; currency: string; equity: number; contracts: DerivOpenContract[] }> {
  // Balance comes from the documented REST account listing; positions from the account's WebSocket.
  const account = (await derivAccounts(cred.token, cred.appId)).find((a) => a.account_id === cred.accountId);
  if (!account) throw new DerivError(`Deriv account ${cred.accountId} is no longer available for this token`);
  return withDeriv(cred, async (s) => {
    const portfolio = await s.send<{ portfolio: { contracts: Json[] } }>({ portfolio: 1 });
    const ids = new Set([
      ...portfolio.portfolio.contracts
        .filter((c) => String(c.contract_type).startsWith("MULT"))
        .map((c) => String(c.contract_id)),
      ...trackedContractIds,
    ]);
    const contracts: DerivOpenContract[] = [];
    for (const id of ids) {
      const res = await s.send<{ proposal_open_contract: Json }>({ proposal_open_contract: 1, contract_id: Number(id) });
      contracts.push(toOpenContract(res.proposal_open_contract));
    }
    const openValue = contracts.filter((c) => !c.is_sold).reduce((sum, c) => sum + c.stake + c.profit, 0);
    return {
      balance: account.balance,
      currency: account.currency,
      equity: account.balance + openValue,
      contracts,
    };
  });
}

// ---------------------------------------------------------------------------
// Trading

export interface DerivOrder {
  symbol: string;
  side: "buy" | "sell";
  stake: number;
  multiplier: number;
  currency: string;
  /** Loss (in account currency) at which Deriv closes the contract. */
  stopLossAmount?: number;
  /** Profit (in account currency) at which Deriv closes the contract. */
  takeProfitAmount?: number;
}

export async function derivOpen(
  cred: DerivCredentials,
  order: DerivOrder,
): Promise<{ contract_id: string; buy_price: number; entry_spot: number | null; adjusted?: string | null }> {
  const round = (n: number) => Math.round(n * 100) / 100;
  let limit_order: Record<string, number> = {};
  if (order.stopLossAmount) limit_order.stop_loss = round(Math.min(order.stopLossAmount, order.stake));
  if (order.takeProfitAmount) limit_order.take_profit = round(order.takeProfitAmount);
  let adjusted: string | null = null;

  return withDeriv(cred, async (s) => {
    const buy = () =>
      s.send<{ buy: Json }>({
        buy: 1,
        price: round(order.stake),
        parameters: {
          amount: round(order.stake),
          basis: "stake",
          contract_type: order.side === "buy" ? "MULTUP" : "MULTDOWN",
          currency: order.currency,
          multiplier: order.multiplier,
          // Deriv's current API names the market "underlying_symbol" ("symbol" is rejected).
          underlying_symbol: order.symbol,
          ...(Object.keys(limit_order).length ? { limit_order } : {}),
        },
      });
    let res: { buy: Json };
    try {
      res = await buy();
    } catch (error) {
      // Deriv caps a stop loss below the stake (it keeps its commission out of it) and can cap a take
      // profit: when it names its limit, trade with that limit rather than lose the trade.
      const fix = error instanceof DerivError ? limitFix(limit_order, error) : null;
      if (!fix) throw error;
      limit_order = fix.limit_order;
      adjusted = fix.note;
      res = await buy();
    }
    const contractId = String(res.buy.contract_id);
    let entry: number | null = null;
    try {
      const poc = await s.send<{ proposal_open_contract: Json }>({
        proposal_open_contract: 1,
        contract_id: Number(contractId),
      });
      entry = toOpenContract(poc.proposal_open_contract).entry_spot;
    } catch {
      // Entry spot is cosmetic; the next sync fills it in.
    }
    return { contract_id: contractId, buy_price: Number(res.buy.buy_price), entry_spot: entry, adjusted };
  });
}

/**
 * The order's stop loss / take profit brought within the limit a Deriv refusal names ("Enter an
 * amount equal to or lower than 7.09."), or null when the refusal isn't about them.
 */
export function limitFix(
  limit: Record<string, number>,
  error: { message: string; field?: string },
): { limit_order: Record<string, number>; note: string } | null {
  const m = error.message.match(/(?:equal to or (?:lower|less) than|no more than|maximum(?: is| of)?|cannot exceed|can't exceed)\s*([\d,]*\.?\d+)/i);
  const max = m ? Number(m[1]!.replace(/,/g, "")) : NaN;
  if (!(max > 0)) return null;
  const field =
    error.field === "stop_loss" || error.field === "take_profit"
      ? error.field
      : limit.stop_loss !== undefined && max < limit.stop_loss
        ? "stop_loss"
        : limit.take_profit !== undefined && max < limit.take_profit
          ? "take_profit"
          : null;
  if (!field || limit[field] === undefined || !(max < limit[field]!)) return null;
  const label = field === "stop_loss" ? "stop loss" : "take profit";
  return {
    limit_order: { ...limit, [field]: max },
    note: `Deriv allows a ${label} of at most ${max.toFixed(2)} on this trade (asked ${limit[field]!.toFixed(2)}), so it uses ${max.toFixed(2)}`,
  };
}

export interface DerivCloseResult {
  sold_for: number;
  /** Final profit/loss from Deriv (commission included), when the contract could be read back. */
  profit: number | null;
  exit_spot: number | null;
  commission: number | null;
}

export async function derivClose(cred: DerivCredentials, contractId: string): Promise<DerivCloseResult> {
  return withDeriv(cred, async (s) => {
    const res = await s.send<{ sell: { sold_for: number } }>({ sell: Number(contractId), price: 0 });
    const result: DerivCloseResult = { sold_for: Number(res.sell.sold_for), profit: null, exit_spot: null, commission: null };
    try {
      // Read the closed contract back for the exit price and Deriv's own profit figure.
      const poc = toOpenContract(
        (await s.send<{ proposal_open_contract: Json }>({ proposal_open_contract: 1, contract_id: Number(contractId) })).proposal_open_contract,
      );
      result.profit = poc.is_sold ? poc.profit : null;
      result.exit_spot = poc.exit_spot ?? poc.current_spot;
      result.commission = poc.commission;
    } catch {
      // The sale went through; the next sync fills in the details.
    }
    return result;
  });
}

/** Candles between two times (for charts of past trades). */
export async function derivCandlesBetween(symbol: string, granularity: number, start: number, end: number): Promise<Candle[]> {
  return withDeriv(null, async (s) => {
    const res = await s.send<{ candles?: Json[] }>({
      ticks_history: symbol,
      start: Math.floor(start),
      end: Math.floor(end),
      style: "candles",
      granularity,
      count: 1000,
    });
    return (res.candles ?? []).map((c) => ({
      epoch: Number(c.epoch),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
    }));
  });
}

// ---------------------------------------------------------------------------
// Market data (public, no token needed)

export interface Candle {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export const DERIV_GRANULARITIES = [60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400] as const;

const multiplierCache = new Map<string, { at: number; values: number[] | null }>();

/**
 * The multipliers Deriv allows on a market, from its public contracts_for (cached for 12 hours),
 * or null when the market has no multiplier contracts.
 */
export async function derivMultipliers(symbol: string): Promise<number[] | null> {
  const hit = multiplierCache.get(symbol);
  if (hit && Date.now() - hit.at < 12 * 3600_000) return hit.values;
  const res = await withDeriv(null, (s) => s.send<{ contracts_for: { available: Json[] } }>({ contracts_for: symbol }));
  const values = [
    ...new Set(
      res.contracts_for.available
        .filter((c) => /^MULT/.test(String(c.contract_type)) && Array.isArray(c.multiplier_range))
        .flatMap((c) => (c.multiplier_range as unknown[]).map(Number))
        .filter((m) => Number.isFinite(m) && m > 0),
    ),
  ].sort((a, b) => a - b);
  const out = values.length ? values : null;
  multiplierCache.set(symbol, { at: Date.now(), values: out });
  return out;
}

/** Deriv returns at most this many candles per request; longer histories are fetched page by page. */
const CANDLES_PER_REQUEST = 1000;

export async function derivCandles(symbol: string, granularity: number, count: number): Promise<Candle[]> {
  return withDeriv(null, (s) =>
    pageCandles(Math.min(Math.max(count, 1), 5000), async (end, requested) => {
      const res = await retryOnce(() =>
        s.send<{ candles?: Json[] }>({
          ticks_history: symbol,
          end,
          count: requested,
          style: "candles",
          granularity,
          ...(end === "latest" ? { adjust_start_time: 1 } : {}),
        }),
      );
      return (res.candles ?? []).map((c) => ({
        epoch: Number(c.epoch),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      }));
    }),
  );
}

/**
 * Collects `wanted` candles, newest last, asking for older pages past closed spells (weekends for
 * gold and forex). At most 12 requests.
 */
export function pageCandles(wanted: number, fetchPage: (end: number | "latest", count: number) => Promise<Candle[]>): Promise<Candle[]> {
  return pageByTime(wanted, fetchPage, (c) => c.epoch);
}

/** Deriv now and then answers "internal server error" or times out; one quick retry covers it. */
async function retryOnce<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof DerivError) || !/internal|timed out|temporar|try again/i.test(error.message)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 500));
    return fn();
  }
}
