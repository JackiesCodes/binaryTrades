/**
 * What the dashboard is looking at: every real account, every demo account, or one account.
 * Pure functions on data the dashboard already has, so switching costs no request.
 */
import type { Book, Trade } from "@/lib/trading/types";

type Account = { id: string; is_demo: boolean; label: string; kind: string; currency: string; balance: number; equity: number; status: string };

export const bookOfAccount = (b: Pick<Account, "is_demo">): Book => (b.is_demo ? "demo" : "real");

export interface Scope<A extends Account = Account> {
  book: Book;
  /** The one account in focus, or null for the whole book. */
  account: A | null;
  accounts: A[];
  ids: Set<string>;
}

export function scopeOf<A extends Account>(brokers: A[], book: Book, accountId: string | null): Scope<A> {
  const account = accountId ? (brokers.find((b) => b.id === accountId) ?? null) : null;
  const accounts = account ? [account] : brokers.filter((b) => bookOfAccount(b) === book);
  return { book: account ? bookOfAccount(account) : book, account, accounts, ids: new Set(accounts.map((a) => a.id)) };
}

/** A trade belongs to the scope by its account; trades from a removed account still count in their book. */
export function inScope(scope: Scope, t: Pick<Trade, "book" | "broker_account_id">): boolean {
  if (scope.account) return t.broker_account_id === scope.account.id;
  return t.book === scope.book;
}

/** Totals per currency: accounts in different currencies are never added together. Largest first. */
export function totalsByCurrency(accounts: Pick<Account, "currency" | "balance" | "equity">[]): { currency: string; balance: number; equity: number }[] {
  const m = new Map<string, { currency: string; balance: number; equity: number }>();
  for (const a of accounts) {
    const cur = (a.currency || "USD").toUpperCase();
    const t = m.get(cur) ?? { currency: cur, balance: 0, equity: 0 };
    t.balance += a.balance || 0;
    t.equity += a.equity || 0;
    m.set(cur, t);
  }
  return [...m.values()].sort((a, b) => b.equity - a.equity);
}

/** Closed-trade figures for an account or a book, from the trades on screen. */
export function tradeStats(trades: Pick<Trade, "pnl" | "status" | "closed_at">[], sinceMs = Date.now() - 30 * 86400_000) {
  const closed = trades.filter((t) => t.status === "closed" && t.closed_at && Date.parse(t.closed_at) >= sinceMs);
  const wins = closed.filter((t) => t.pnl > 0).length;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const today = closed.filter((t) => Date.parse(t.closed_at!) >= startOfDay.getTime()).reduce((s, t) => s + t.pnl, 0);
  return {
    closed: closed.length,
    winRate: closed.length ? (wins / closed.length) * 100 : null,
    pnl: closed.reduce((s, t) => s + t.pnl, 0),
    todayClosed: today,
  };
}
