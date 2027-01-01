import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import type { BrokerAdapter, BrokerPosition, OpenRequest } from "@/lib/brokers/api";
import { roundToStep, sizeFromRisk } from "@/lib/brokers/api/sizing";
import { activeTrades, apiCredentials, botCandles, brokerSymbols, clearCandleCache, deps, encryptCredentials, marketHistory, processSignal, repairBotSymbol, resolveBrokerSymbol, runEngineTick, tidyAccountNames } from "@/lib/trading/engine";
import { getStore, newId, nowIso, resetStore } from "@/lib/trading/store";
import type { Bot, BrokerAccount } from "@/lib/trading/types";

// A broker in memory, standing in for OANDA / Bybit / cTrader...: positions open and close as told.
let positions: BrokerPosition[] = [];
let closedResults: Record<string, { pnl: number; exit: number }> = {};
let opened: OpenRequest[] = [];
let equity = 1000;

const fake: BrokerAdapter = {
  kind: "oanda",
  name: "OANDA",
  sizeUnit: "units",
  account: async () => ({ login: "001", server: "practice", currency: "USD", balance: equity, equity, is_demo: true }),
  snapshot: async () => ({ account: { login: "001", server: "practice", currency: "USD", balance: equity, equity, is_demo: true }, positions }),
  price: async () => 1.1,
  open: async (_c, r) => {
    opened.push(r);
    const size = sizeFromRisk({ riskMoney: r.riskMoney, stopDistance: Math.abs(1.1 - r.sl), valuePerPoint: 1, step: 1, min: 1 });
    const ref = `T${opened.length}`;
    positions.push({ ref, symbol: r.symbol, side: r.side, size, entry: 1.1, current: 1.1, pnl: 0, sl: r.sl, tp: r.tp });
    return { ref, size, entry: 1.1 };
  },
  close: async (_c, t) => {
    positions = positions.filter((p) => p.ref !== t.ref);
    return { pnl: 7.5, exit: 1.1075 };
  },
  closedResult: async (_c, t) => closedResults[t.ref] ?? null,
  candles: async (_c, _s, tf, count) =>
    Array.from({ length: count }, (_, i) => ({ epoch: Math.floor(Date.now() / 1000 / tf) * tf - (count - i) * tf, open: 2, high: 2, low: 2, close: 2 })),
};
deps.apiAdapter = () => fake;
deps.candles = async (_s, g, count) =>
  Array.from({ length: count }, (_, i) => ({ epoch: Math.floor(Date.now() / 1000 / g) * g - (count - i) * g, open: 1.1, high: 1.1, low: 1.1, close: 1.1 }));

const U = "user-api";

async function account(): Promise<BrokerAccount> {
  const a: BrokerAccount = {
    id: newId(), user_id: U, kind: "oanda", label: "OANDA practice", status: "connected", login: "001", server: "practice",
    currency: "USD", balance: equity, equity, is_demo: true, encrypted_token: encryptCredentials({ token: "t", account_id: "001", env: "practice" }),
    app_id: null, bridge_key_hash: null, last_sync_at: nowIso(), error: null, created_at: nowIso(),
  };
  await getStore().brokers.insert(a);
  return a;
}

function bot(brokerId: string, patch: Partial<Bot> = {}): Bot {
  return {
    id: newId(), user_id: U, name: "API bot", source: "tradingview", broker_account_id: brokerId, symbol: "EUR_USD", data_symbol: "frxEURUSD",
    price_source: "deriv", timeframe: 900, strategy: null, status: "running", paused_reason: null, risk_percent: 1, deriv_multiplier: 100,
    magic: 770002, webhook_passphrase: "secret", last_bar_epoch: null, last_signal_at: null, created_at: nowIso(), ...patch,
  };
}

beforeEach(() => {
  process.env.DATA_FILE = join(mkdtempSync(join(tmpdir(), "amogana-api-")), "store.json");
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  resetStore();
  clearCandleCache();
  positions = [];
  closedResults = {};
  opened = [];
  equity = 1000;
});

describe("API brokers in the engine", () => {
  it("opens straight at the broker, sized from the risk and the stop, and keeps the credentials encrypted", async () => {
    const a = await account();
    expect(a.encrypted_token).not.toContain("001");
    expect(apiCredentials(a)).toEqual({ token: "t", account_id: "001", env: "practice" });
    const b = bot(a.id);
    await getStore().bots.insert(b);
    const s = await processSignal({ bot: b, source: "tradingview", action: "buy", price: 1.1, sl: 1.09, tp: 1.12 });
    expect(s.status).toBe("accepted");
    expect(opened[0]).toMatchObject({ symbol: "EUR_USD", side: "buy", riskMoney: 10, sl: 1.09, tp: 1.12 });
    const [t] = await activeTrades(U, { bot_id: b.id });
    // $10 over a 0.01 stop at $1 per unit per 1.0 → 1000 units.
    expect(t).toMatchObject({ status: "open", broker_ref: "T1", size: 1000, size_unit: "units", book: "demo" });
  });

  it("refuses a trade without a stop, since the size comes from the stop", async () => {
    const a = await account();
    const b = bot(a.id);
    await getStore().bots.insert(b);
    const s = await processSignal({ bot: b, source: "tradingview", action: "buy", price: 1.1 });
    expect(s.status).toBe("rejected");
    expect(opened).toHaveLength(0);
  });

  it("follows the position every minute and records the broker's result when its stop or target closes it", async () => {
    const a = await account();
    const b = bot(a.id);
    await getStore().bots.insert(b);
    await processSignal({ bot: b, source: "tradingview", action: "sell", price: 1.1, sl: 1.11 });
    positions[0]!.pnl = -3.2;
    positions[0]!.current = 1.1032;
    equity = 996.8;
    await runEngineTick();
    let [t] = await activeTrades(U, { bot_id: b.id });
    expect(t).toMatchObject({ pnl: -3.2, current_price: 1.1032 });
    expect((await getStore().brokers.get(a.id))!.equity).toBeCloseTo(996.8);

    positions = []; // the stop was hit at the broker
    closedResults.T1 = { pnl: -10.1, exit: 1.11 };
    await runEngineTick();
    expect(await activeTrades(U, { bot_id: b.id })).toHaveLength(0);
    [t] = await getStore().trades.all({ eq: { bot_id: b.id } });
    expect(t).toMatchObject({ status: "closed", pnl: -10.1, exit_price: 1.11 });
    expect(t!.close_reason).toContain("Closed at OANDA");
  });

  it("closes at the broker on an opposite signal, and shows positions opened elsewhere", async () => {
    const a = await account();
    const b = bot(a.id);
    await getStore().bots.insert(b);
    await processSignal({ bot: b, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 });
    await processSignal({ bot: b, source: "tradingview", action: "close" });
    const [closed] = await getStore().trades.all({ eq: { status: "closed" } });
    expect(closed).toMatchObject({ pnl: 7.5, exit_price: 1.1075 });

    positions.push({ ref: "X9", symbol: "XAU_USD", side: "buy", size: 2, entry: 2000, current: 2001, pnl: 2, sl: null, tp: null });
    await runEngineTick();
    const external = (await activeTrades(U)).find((t) => t.broker_ref === "X9");
    expect(external).toMatchObject({ external: true, symbol: "XAU_USD", size_unit: "units" });
  });

  it("reads the broker's own candles when the bot uses broker prices", async () => {
    const a = await account();
    const b = bot(a.id, { price_source: "broker" });
    const candles = await botCandles(b, 50);
    expect(candles!.at(-1)!.close).toBe(2);
    expect(candles!.length).toBeGreaterThanOrEqual(50);
  });

  it("marks the account as an error, with the broker's message, when the broker refuses", async () => {
    const a = await account();
    const prev = fake.snapshot;
    fake.snapshot = async () => {
      throw new Error("OANDA: Insufficient authorization to perform request.");
    };
    try {
      await runEngineTick();
    } finally {
      fake.snapshot = prev;
    }
    expect(await getStore().brokers.get(a.id)).toMatchObject({ status: "error", error: "OANDA: Insufficient authorization to perform request." });
  });
});

describe("the broker's own symbol names", () => {
  const names = ["EURUSDm", "GBPUSDm", "XAUUSDm", "USDJPYm"];
  const withList = { ...fake, symbols: async () => names };

  it("finds XAUUSDm for XAUUSD on an Exness m account", async () => {
    deps.apiAdapter = () => withList;
    try {
      const a = await account();
      expect(await brokerSymbols(a)).toEqual(names);
      expect((await resolveBrokerSymbol(a, "XAUUSD"))?.symbol).toBe("XAUUSDm");
    } finally {
      deps.apiAdapter = () => fake;
    }
  });

  it("switches a bot saved with the plain name, but never under an open trade", async () => {
    deps.apiAdapter = () => withList;
    try {
      const a = await account();
      const b = bot(a.id, { symbol: "XAUUSD", data_symbol: "frxXAUUSD", source: "builtin" });
      await getStore().bots.insert(b);
      expect(await repairBotSymbol(b)).toBe("XAUUSDm");
      expect((await getStore().bots.get(b.id))?.symbol).toBe("XAUUSDm");
      // Already right: nothing to do.
      expect(await repairBotSymbol({ ...b, symbol: "XAUUSDm" })).toBeNull();

      const c = bot(a.id, { symbol: "EURUSD", source: "builtin" });
      await getStore().bots.insert(c);
      await processSignal({ bot: c, source: "tradingview", action: "buy", price: 1.1, sl: 1.09, tp: 1.12 });
      expect((await activeTrades(U, { bot_id: c.id })).length).toBe(1);
      expect(await repairBotSymbol(c)).toBeNull();
    } finally {
      deps.apiAdapter = () => fake;
    }
  });

  it("tests on the broker's own candles, and falls back to Deriv's same market with a note", async () => {
    const a = await account();
    const own = await marketHistory(U, { broker_account_id: a.id, symbol: "XAUUSDm", data_symbol: "frxXAUUSD", timeframe: 60, count: 400, min: 300 });
    expect(own).toMatchObject({ source: "broker", symbol: "XAUUSDm" });
    expect(own.candles[0]!.close).toBe(2); // the fake broker's candles, not Deriv's (1.1)

    deps.apiAdapter = () => ({ ...fake, candles: async () => { throw new Error("no history"); } });
    try {
      const fallback = await marketHistory(U, { broker_account_id: a.id, symbol: "XAUUSDm", data_symbol: "frxXAUUSD", timeframe: 60, count: 400 });
      expect(fallback.source).toBe("deriv");
      expect(fallback.note).toMatch(/XAUUSDm.*no history.*Deriv's frxXAUUSD/);
      // A market only the broker has: no Deriv fallback, so the error is shown.
      await expect(marketHistory(U, { broker_account_id: a.id, symbol: "USTECm", timeframe: 60, count: 400 })).rejects.toThrow(/USTECm/);
    } finally {
      deps.apiAdapter = () => fake;
    }
    expect((await marketHistory(U, { data_symbol: "R_75", timeframe: 60, count: 10 })).source).toBe("deriv");
  });

  it("says nothing when the platform can't list its names", async () => {
    const a = await account();
    expect(await brokerSymbols(a)).toBeNull();
    expect(await resolveBrokerSymbol(a, "XAUUSD")).toBeNull();
  });
});

describe("short account names", () => {
  it("renames the old automatic names once, oldest first, and leaves chosen names alone", async () => {
    const mk = async (label: string, server: string, login: string, kind: BrokerAccount["kind"] = "metarpc") => {
      const a = await account();
      await getStore().brokers.update(a.id, { label, server, login, kind });
      return a.id;
    };
    const exness = await mk("MetaTrader 5 (MetaRPC) Demo 492123043", "Exness-MT5Trial8", "492123043");
    const deriv = await mk("MetaTrader 5 (MetaRPC) Demo 203047347", "Deriv-Demo", "203047347");
    const options = await mk("Deriv Demo DOT92728223", "", "DOT92728223", "deriv");
    const second = await mk("MetaTrader 5 (MetaRPC) Demo 11117347", "Exness-MT5Trial9", "11117347");
    const mine = await mk("My gold account", "Exness-MT5Trial8", "55");
    const unknown = await mk("MetaTrader 5 (MetaRPC) Demo 9", "Demo-Server", "9");
    await tidyAccountNames(U);
    const label = async (id: string) => (await getStore().brokers.get(id))!.label;
    expect(await label(exness)).toBe("Exness");
    expect(await label(deriv)).toBe("Deriv MT5");
    expect(await label(options)).toBe("Deriv");
    expect(await label(second)).toBe("Exness 7347");
    expect(await label(mine)).toBe("My gold account");
    expect(await label(unknown)).toBe("MetaTrader 5 (MetaRPC) Demo 9");
  });
});

describe("trade size from risk", () => {
  it("rounds down to the broker's step so a trade never risks more than asked", () => {
    expect(sizeFromRisk({ riskMoney: 20, stopDistance: 0.0013, valuePerPoint: 100_000, step: 0.01, min: 0.01 })).toBe(0.15);
    expect(roundToStep(0.30000000000000004, 0.1)).toBe(0.3);
  });

  it("uses the minimum size when it risks at most 1.5× the amount, and refuses beyond that", () => {
    expect(sizeFromRisk({ riskMoney: 10, stopDistance: 1, valuePerPoint: 1, step: 0.1, min: 12 })).toBe(12);
    expect(() => sizeFromRisk({ riskMoney: 10, stopDistance: 1, valuePerPoint: 1, step: 0.1, min: 20 })).toThrow(/1.5×/);
  });

  it("caps at the broker's largest size", () => {
    expect(sizeFromRisk({ riskMoney: 1e6, stopDistance: 1, valuePerPoint: 1, step: 0.01, min: 0.01, max: 50 })).toBe(50);
  });
});
