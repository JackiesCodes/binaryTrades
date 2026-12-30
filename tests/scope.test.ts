import { describe, expect, it } from "vitest";

import { inScope, scopeOf, totalsByCurrency, tradeStats } from "@/lib/scope";

const acc = (id: string, is_demo: boolean, currency: string, balance: number, equity = balance) => ({ id, is_demo, currency, balance, equity, label: id, kind: "mt5", status: "connected" });
const brokers = [acc("deriv-d", true, "USD", 1000), acc("exness-d", true, "USD", 500, 520), acc("oanda-d", true, "EUR", 300), acc("deriv-r", false, "USD", 50)];

describe("dashboard scope", () => {
  it("a whole book, or one account (whose book wins)", () => {
    expect(scopeOf(brokers, "demo", null).accounts.map((a) => a.id)).toEqual(["deriv-d", "exness-d", "oanda-d"]);
    const one = scopeOf(brokers, "real", "exness-d");
    expect(one.book).toBe("demo");
    expect(one.accounts.map((a) => a.id)).toEqual(["exness-d"]);
    expect(scopeOf(brokers, "real", "gone").accounts.map((a) => a.id)).toEqual(["deriv-r"]);
  });

  it("trades by account, or by book for the whole book", () => {
    const one = scopeOf(brokers, "demo", "exness-d");
    expect(inScope(one, { book: "demo", broker_account_id: "exness-d" })).toBe(true);
    expect(inScope(one, { book: "demo", broker_account_id: "deriv-d" })).toBe(false);
    expect(inScope(scopeOf(brokers, "demo", null), { book: "demo", broker_account_id: null })).toBe(true);
  });

  it("never adds different currencies together", () => {
    expect(totalsByCurrency(scopeOf(brokers, "demo", null).accounts)).toEqual([
      { currency: "USD", balance: 1500, equity: 1520 },
      { currency: "EUR", balance: 300, equity: 300 },
    ]);
  });

  it("30-day trade figures", () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 40 * 86400_000).toISOString();
    const s = tradeStats([
      { pnl: 5, status: "closed", closed_at: now },
      { pnl: -2, status: "closed", closed_at: now },
      { pnl: 100, status: "closed", closed_at: old },
      { pnl: 0, status: "rejected", closed_at: now },
    ]);
    expect(s).toMatchObject({ closed: 2, winRate: 50, pnl: 3, todayClosed: 3 });
  });
});
