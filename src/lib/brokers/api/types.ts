import type { Candle } from "@/lib/strategies/types";
import type { Side } from "@/lib/trading/types";

/**
 * Brokers binaryTrades talks to directly over their official APIs, server to server.
 * Nothing has to run on your own computer: the site places, follows and closes the
 * trades itself. (Deriv has its own code; MetaTrader 5 through the bridge EA is "mt5".)
 */
export const API_BROKER_KINDS = ["metaapi", "metarpc", "ctrader", "oanda", "tradelocker", "binance", "bybit"] as const;
export type ApiBrokerKind = (typeof API_BROKER_KINDS)[number];

export function isApiBrokerKind(kind: string): kind is ApiBrokerKind {
  return (API_BROKER_KINDS as readonly string[]).includes(kind);
}

/**
 * What an adapter needs to reach one account: keys, logins and the ids found when it
 * was connected. Stored encrypted as JSON (BrokerAccount.encrypted_token).
 */
export type ApiCredentials = Record<string, string>;

export interface AccountInfo {
  /** Account number or id at the broker. */
  login: string;
  /** Server, environment or region, e.g. "practice" on OANDA. */
  server: string;
  currency: string;
  balance: number;
  equity: number;
  is_demo: boolean;
}

/** An open position as the broker reports it. */
export interface BrokerPosition {
  /** The broker's id for it (trade id, position id or, on one-way crypto accounts, the symbol). */
  ref: string;
  symbol: string;
  side: Side;
  size: number;
  entry: number;
  current: number | null;
  /** Unrealised profit in the account's currency. */
  pnl: number;
  sl: number | null;
  tp: number | null;
}

export interface Snapshot {
  account: AccountInfo;
  positions: BrokerPosition[];
}

export interface OpenRequest {
  symbol: string;
  side: Side;
  /** Money lost if the stop is hit, in the account's currency. Sizes the trade. */
  riskMoney: number;
  sl: number;
  tp: number | null;
  /** Short label stored with the order where the broker allows one, e.g. "bt:1a2b3c4d". */
  comment: string;
  magic: number;
}

export interface OpenResult {
  ref: string;
  size: number;
  entry: number | null;
  /** Something worth telling the user, e.g. the size was rounded to the broker's step. */
  note?: string;
}

export interface CloseResult {
  /** Realised profit, when the broker reports it on closing. */
  pnl: number | null;
  exit: number | null;
}

export interface TradeRef {
  ref: string;
  symbol: string;
  side: Side;
  size: number;
  /** When binaryTrades opened it (ISO), to find its result in the broker's history. */
  opened_at: string;
}

export interface BrokerAdapter {
  kind: ApiBrokerKind;
  /** Name shown to users. */
  name: string;
  /** How sizes are counted: MT5-style lots, or units / coins. */
  sizeUnit: "lots" | "units";
  /**
   * Accounts one login or key can reach (when connecting): one set of credentials each,
   * e.g. a demo and a real account under one OANDA token.
   */
  discover?(c: ApiCredentials): Promise<ApiCredentials[]>;
  /** New credentials when tokens need renewing (saved by the engine), else null. */
  refresh?(c: ApiCredentials): Promise<ApiCredentials | null>;
  /** Checks the credentials and returns the account (used when connecting). */
  account(c: ApiCredentials): Promise<AccountInfo>;
  /** Account and open positions, every minute. */
  snapshot(c: ApiCredentials): Promise<Snapshot>;
  /** Latest price (mid) of a market. */
  price(c: ApiCredentials, symbol: string): Promise<number>;
  /** Market order sized from riskMoney and the stop, with the stop and target attached at the broker. */
  open(c: ApiCredentials, req: OpenRequest): Promise<OpenResult>;
  close(c: ApiCredentials, trade: TradeRef): Promise<CloseResult>;
  /** Result of a trade that is no longer open (closed by its stop or target, or by hand). Null if not found yet. */
  closedResult(c: ApiCredentials, trade: TradeRef): Promise<CloseResult | null>;
  /** Every market name this account can trade, exactly as the broker spells them (e.g. "XAUUSDm"). */
  symbols?(c: ApiCredentials): Promise<string[]>;
  /** Candles, oldest first, the newest possibly still forming. timeframe in seconds. */
  candles(c: ApiCredentials, symbol: string, timeframe: number, count: number): Promise<Candle[]>;
}

/** An error worth showing the user as it is (wrong key, market closed, size too small...). */
export class BrokerError extends Error {}
