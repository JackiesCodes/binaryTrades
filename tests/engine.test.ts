import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { ingestMt5Report, type Mt5Report } from "@/lib/brokers/mt5";
import { encryptSecret } from "@/lib/secrets";
import { activeTrades, alertTrade, bookEquity, clearCandleCache, deps, manageTrails, processSignal, runBuiltinBot, runEngineTick, setKillSwitch } from "@/lib/trading/engine";
import { forUser, getSettings, getStore, newId, nowIso, resetStore, updateSettings } from "@/lib/trading/store";
import type { Bot, BrokerAccount, Challenge } from "@/lib/trading/types";

// ---------------------------------------------------------------------------
// Fake Deriv: contracts live in memory; equity is set per test.

let price = 1.1;
let derivEquity: Record<string, number> = {};
let contracts: Array<{ id: string; stake: number; side: "buy" | "sell"; sold: boolean }> = [];

// Candles start on whole multiples of their length, like a real feed: the newest closed candle only
// changes when a new candle period begins, not every second (which made two ticks in a row flaky).
deps.candles = async (_symbol, granularity, count) =>
  Array.from({ length: count }, (_, i) => ({
    epoch: Math.floor(Date.now() / 1000 / granularity) * granularity - (count - i) * granularity,
    open: price,
    high: price,
    low: price,
    close: price,
  }));
deps.derivOpen = async (_cred, order) => {
  const id = `c${contracts.length + 1}`;
  contracts.push({ id, stake: order.stake, side: order.side, sold: false });
  return { contract_id: id, buy_price: order.stake, entry_spot: price };
};
deps.derivClose = async (_token, id) => {
  const c = contracts.find((x) => x.id === id)!;
  c.sold = true;
  return { sold_for: c.stake + 5, profit: 5, exit_spot: price, commission: 0.4 };
};
deps.derivSnapshot = async (cred) => ({
  balance: derivEquity[cred.token] ?? 0,
  currency: "USD",
  equity: derivEquity[cred.token] ?? 0,
  contracts: [],
});

const U = "user-a";

async function derivAccount(token: string, isDemo: boolean, equity: number, userId = U): Promise<BrokerAccount> {
  derivEquity[token] = equity;
  const account: BrokerAccount = {
    id: newId(), user_id: userId, kind: "deriv", label: isDemo ? "Deriv demo" : "Deriv real", status: "connected", login: token,
    server: null, currency: "USD", balance: equity, equity, is_demo: isDemo, encrypted_token: encryptSecret(token), app_id: "12345",
    bridge_key_hash: null, last_sync_at: nowIso(), error: null, created_at: nowIso(),
  };
  await getStore().brokers.insert(account);
  return account;
}

function makeBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: newId(),
    user_id: U,
    name: "Test bot",
    source: "tradingview",
    broker_account_id: null,
    symbol: "frxEURUSD",
    data_symbol: "frxEURUSD",
    price_source: "deriv",
    timeframe: 3600,
    strategy: null,
    status: "running",
    paused_reason: null,
    risk_percent: 1,
    deriv_multiplier: 100,
    magic: 770001,
    webhook_passphrase: "secret",
    last_bar_epoch: null,
    last_signal_at: null,
    created_at: nowIso(),
    ...patch,
  };
}

beforeEach(() => {
  process.env.DATA_FILE = join(mkdtempSync(join(tmpdir(), "amogana-")), "store.json");
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  resetStore();
  clearCandleCache();
  price = 1.1;
  derivEquity = {};
  contracts = [];
});

describe("trading engine", () => {
  it("trades on the bot's account and takes real/demo from that account", async () => {
    const demo = await derivAccount("demo-token", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(bot);

    const s1 = await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.089 });
    expect(s1.status).toBe("accepted");
    const [long] = await activeTrades(U, { bot_id: bot.id });
    expect(long).toMatchObject({ book: "demo", size_unit: "stake", broker_ref: "c1", broker_account_id: demo.id });
    // $10 risk (1% of 1000) over a 1% stop at ×100 → $10 stake.
    expect(long!.size).toBeCloseTo(10);

    const s2 = await processSignal({ bot, source: "tradingview", action: "sell", price: 1.1, sl: 1.111 });
    expect(s2.status).toBe("accepted");
    const closed = await getStore().trades.all({ eq: { status: "closed" } });
    expect(closed[0]!.pnl).toBeCloseTo(5);
    // Closed trades record the real exit price and Deriv's commission.
    expect(closed[0]!.exit_price).toBeCloseTo(1.1);
    expect(closed[0]!.close_reason).toContain("Deriv commission 0.40");
    expect((await activeTrades(U, { bot_id: bot.id }))[0]!.side).toBe("sell");
  });

  it("refuses to trade without a broker account", async () => {
    const bot = makeBot();
    await getStore().bots.insert(bot);
    const s = await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1 });
    expect(s).toMatchObject({ status: "rejected" });
    expect(s.reason).toMatch(/no broker account/i);
  });

  it("protect profits: the stop moves to break-even, follows the price, and the trade closes when it comes back", async () => {
    const demo = await derivAccount("trail", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, trail: { start_r: 1, distance_r: 1 } });
    await getStore().bots.insert(bot);
    expect((await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 })).status).toBe("accepted");
    const [t] = await activeTrades(U, { bot_id: bot.id });
    const setPrice = (p: number) => getStore().trades.update(t!.id, { current_price: p });

    await setPrice(1.105); // +0.5 R: nothing yet
    await manageTrails(U);
    expect(await getStore().trades.get(t!.id)).toMatchObject({ best_price: 1.105, trail_stop: null });

    await setPrice(1.115); // +1.5 R: stop 1 R behind the best price = 1.105
    await manageTrails(U);
    const moved = (await getStore().trades.get(t!.id))!;
    expect(moved.best_price).toBe(1.115);
    expect(moved.trail_stop).toBeCloseTo(1.105, 9);
    expect((await getStore().logs.all()).some((l) => /in profit — stop moved to 1\.105 and now follows the price/.test(l.message))).toBe(true);

    await setPrice(1.104); // back through it: closed, in profit
    await manageTrails(U);
    const closed = (await getStore().trades.get(t!.id))!;
    expect(closed.status).toBe("closed");
    expect(closed.close_reason).toMatch(/^Trailing stop/);
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(0);
  });

  it("protect profits: a break-even close is named so, and bots without it are left alone", async () => {
    const demo = await derivAccount("trail2", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, trail: { start_r: 1, distance_r: 1 } });
    const plain = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(bot);
    await getStore().bots.insert(plain);
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 });
    await processSignal({ bot: plain, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 });
    const [t] = await activeTrades(U, { bot_id: bot.id });
    const [p] = await activeTrades(U, { bot_id: plain.id });
    for (const id of [t!.id, p!.id]) await getStore().trades.update(id, { current_price: 1.11 }); // exactly +1 R
    await manageTrails(U);
    expect((await getStore().trades.get(t!.id))!.trail_stop).toBeCloseTo(1.1, 9);
    for (const id of [t!.id, p!.id]) await getStore().trades.update(id, { current_price: 1.0995 });
    await manageTrails(U);
    expect((await getStore().trades.get(t!.id))!.close_reason).toMatch(/^Break-even stop/);
    expect((await getStore().trades.get(p!.id))!.status).toBe("open"); // no protect-profits setting
  });

  it("outside its trading hours a bot closes but doesn't open; your own orders still go through", async () => {
    const demo = await derivAccount("t", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(bot);
    expect((await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.089 })).status).toBe("accepted");

    const h = new Date().getUTCHours();
    const closedNow = { ...bot, trading_hours: { from: (h + 2) % 24, to: (h + 3) % 24, days: [0, 1, 2, 3, 4, 5, 6], tz: "UTC" } };
    const s = await processSignal({ bot: closedNow, source: "tradingview", action: "sell", price: 1.1, sl: 1.111 });
    expect(s.status).toBe("rejected");
    expect(s.reason).toMatch(/^Outside its trading hours \(every day \d\d:00–\d\d:00\)$/);
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(0); // the buy was still closed

    expect((await processSignal({ bot: closedNow, source: "manual", action: "sell", price: 1.1, sl: 1.111 })).status).toBe("accepted");
    const allDay = { ...bot, trading_hours: { from: 0, to: 0, days: [0, 1, 2, 3, 4, 5, 6], tz: "UTC" } };
    expect((await processSignal({ bot: allDay, source: "tradingview", action: "buy", price: 1.1, sl: 1.089 })).status).toBe("accepted");
  });

  it("ignores duplicate alerts and paused bots", async () => {
    const demo = await derivAccount("t", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(bot);
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, external_id: "a" });
    expect((await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, external_id: "a" })).status).toBe("duplicate");

    const paused = makeBot({ status: "paused", broker_account_id: demo.id });
    await getStore().bots.insert(paused);
    expect((await processSignal({ bot: paused, source: "tradingview", action: "buy", price: 1.1 })).status).toBe("rejected");
  });

  it("a demo loss pauses demo bots only; real bots keep running", async () => {
    await updateSettings(U, { daily_loss_limit: 50 });
    const demo = await derivAccount("demo", true, 1000);
    const real = await derivAccount("real", false, 1000);
    const demoBot = makeBot({ broker_account_id: demo.id });
    const realBot = makeBot({ broker_account_id: real.id });
    await getStore().bots.insert(demoBot);
    await getStore().bots.insert(realBot);

    await runEngineTick(); // starts both days at 1000
    derivEquity.demo = 900;
    await runEngineTick();

    expect((await getStore().bots.get(demoBot.id))!.status).toBe("paused");
    expect((await getStore().bots.get(realBot.id))!.status).toBe("running");
    expect((await getSettings(U)).kill_switch).toBe(false);
  });

  it("a real-account drawdown fires the kill switch; a demo one does not", async () => {
    await updateSettings(U, { daily_loss_limit: 0, max_drawdown_percent: 10 });
    const demo = await derivAccount("demo", true, 1000);
    await runEngineTick();
    derivEquity.demo = 800;
    await runEngineTick();
    expect((await getSettings(U)).kill_switch).toBe(false);

    await derivAccount("real", false, 1000);
    await runEngineTick();
    derivEquity.real = 850;
    await runEngineTick();
    expect((await getSettings(U)).kill_switch).toBe(true);
    expect(demo).toBeTruthy();
  });

  it("kill switch pauses everything and closes positions", async () => {
    const demo = await derivAccount("t", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(bot);
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1 });
    await setKillSwitch(U, true);
    expect(await activeTrades(U)).toHaveLength(0);
    expect((await getStore().bots.get(bot.id))!.status).toBe("paused");
  });
});

describe("demo challenges", () => {
  const challenge = (patch: Partial<Challenge> = {}): Challenge => ({
    risk_percent: 30,
    target_multiple: 2,
    hours: 24,
    started_at: nowIso(),
    start_equity: 1000,
    ended_at: null,
    result: null,
    end_equity: null,
    ...patch,
  });

  it("risks the challenge's percentage on a demo account, staking up to the whole account", async () => {
    const demo = await derivAccount("demo", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, challenge: challenge() });
    await getStore().bots.insert(bot);
    // 30% of 1000 = 300 risk; a 0.01% stop would need a 30,000 stake, capped at the whole account.
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.1 - 0.00011 });
    const [t] = await activeTrades(U, { bot_id: bot.id });
    expect(t!.risk_amount).toBeCloseTo(300);
    expect(t!.size).toBeCloseTo(1000);
  });

  it("is ignored on a real account: the bot's own risk and a quarter-of-equity stake cap still apply", async () => {
    const real = await derivAccount("real", false, 1000);
    const bot = makeBot({ broker_account_id: real.id, challenge: challenge({ risk_percent: 50 }) });
    await getStore().bots.insert(bot);
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.1 - 0.00011 });
    const [t] = await activeTrades(U, { bot_id: bot.id });
    // The bot's own 1% (not the challenge's 50%), and at most a quarter of the account staked.
    expect(t!.risk_amount).toBeCloseTo(10);
    expect(t!.size).toBeCloseTo(250);
    // …and the next tick ends it, because challenges only run on demo accounts.
    await runEngineTick();
    const after = (await getStore().bots.get(bot.id))!;
    expect(after.challenge).toMatchObject({ result: "stopped" });
    expect(after.status).toBe("paused");
  });

  it("is not paused by the demo account's daily loss limit; other demo bots are", async () => {
    await updateSettings(U, { daily_loss_limit: 50 });
    const demo = await derivAccount("demo", true, 1000);
    const challenger = makeBot({ broker_account_id: demo.id, challenge: challenge() });
    const other = makeBot({ broker_account_id: demo.id });
    await getStore().bots.insert(challenger);
    await getStore().bots.insert(other);
    await runEngineTick();
    derivEquity.demo = 700;
    await runEngineTick();
    expect((await getStore().bots.get(challenger.id))!.status).toBe("running");
    expect((await getStore().bots.get(other.id))!.status).toBe("paused");
    // Its own trades still pass the risk check despite the demo day being down 300.
    const s = await processSignal({ bot: (await getStore().bots.get(challenger.id))!, source: "tradingview", action: "buy", price: 1.1 });
    expect(s.status).toBe("accepted");
  });

  it.each([
    ["won", 2000, {}],
    ["lost", 100, {}],
    ["expired", 1100, { started_at: new Date(Date.now() - 25 * 3600_000).toISOString() }],
  ] as const)("ends as %s: closes the bot's trades and pauses it", async (result, equity, patch) => {
    const demo = await derivAccount("demo", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, challenge: challenge(patch) });
    await getStore().bots.insert(bot);
    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1 });
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(1);
    derivEquity.demo = equity;
    await runEngineTick();
    const after = (await getStore().bots.get(bot.id))!;
    expect(after.challenge).toMatchObject({ result, end_equity: equity });
    expect(after.challenge!.ended_at).toBeTruthy();
    expect(after.status).toBe("paused");
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(0);
  });

  it("keeps running between its limits", async () => {
    const demo = await derivAccount("demo", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, challenge: challenge() });
    await getStore().bots.insert(bot);
    derivEquity.demo = 1900;
    await runEngineTick();
    derivEquity.demo = 150;
    await runEngineTick();
    const after = (await getStore().bots.get(bot.id))!;
    expect(after.challenge!.ended_at).toBeNull();
    expect(after.status).toBe("running");
  });
});

describe("MT5 bridge", () => {
  async function mt5Account(patch: Partial<BrokerAccount> = {}): Promise<BrokerAccount> {
    const account: BrokerAccount = {
      id: newId(), user_id: U, kind: "mt5", label: "Exness MT5", status: "connected", login: null, server: null,
      currency: "USD", balance: 1000, equity: 1000, is_demo: true, encrypted_token: null, app_id: null,
      bridge_key_hash: "x", last_sync_at: nowIso(), error: null, created_at: nowIso(), ...patch,
    };
    await getStore().brokers.insert(account);
    return account;
  }

  const report: Mt5Report = {
    login: "123", server: "Exness-MT5Trial", company: "Exness", currency: "USD", balance: 1000, equity: 1000, is_demo: true,
    positions: [], deals: [], results: [], candles: [],
  };

  it("queues an order, links the fill and books the close", async () => {
    const account = await mt5Account();
    const bot = makeBot({ broker_account_id: account.id, symbol: "EURUSDm" });
    await getStore().bots.insert(bot);

    await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 });
    const lines = (await ingestMt5Report(account, report)).split("\n");
    expect(lines).toHaveLength(1);
    const [commandId, type, symbol, side, riskMoney] = lines[0]!.split("|");
    expect([type, symbol, side, riskMoney]).toEqual(["open", "EURUSDm", "buy", "10"]);

    await ingestMt5Report(account, {
      ...report,
      results: [{ command_id: commandId!, ok: true, ticket: "555", price: 1.1001, volume: 0.1 }],
      positions: [{ ticket: "555", symbol: "EURUSDm", type: "buy", volume: 0.1, price_open: 1.1001, price_current: 1.1011, sl: 1.09, tp: 0, profit: 10, magic: 770001, comment: "" }],
    });
    let [trade] = await activeTrades(U, { bot_id: bot.id });
    expect(trade).toMatchObject({ status: "open", broker_ref: "555", pnl: 10, book: "demo" });

    await ingestMt5Report(account, { ...report, deals: [{ position_id: "555", profit: 25, price: 1.1026 }] });
    [trade] = await getStore().trades.all({ eq: { bot_id: bot.id } });
    expect(trade).toMatchObject({ status: "closed", pnl: 25 });
  });

  it("files a new account under its own kind without counting it as profit, and keeps it when offline", async () => {
    const account = await mt5Account({ equity: 0, last_sync_at: null, status: "waiting", is_demo: false });
    await runEngineTick(); // starts both days at 0
    await ingestMt5Report((await getStore().brokers.get(account.id))!, { ...report, is_demo: true });
    const settings = await getSettings(U);
    expect(settings.books.demo.day_start_equity).toBe(1000);
    expect(settings.books.real.day_start_equity).toBe(0);

    await getStore().brokers.update(account.id, { status: "waiting" });
    expect(await bookEquity(U, "demo")).toBe(1000);
    expect(await bookEquity(U, "real")).toBe(0);
  });

  it("asks the EA for broker candles and trades a script on them, with the script's own stop", async () => {
    const account = await mt5Account();
    const bot = makeBot({
      broker_account_id: account.id,
      symbol: "EURUSDm",
      price_source: "broker",
      source: "builtin",
      timeframe: 3600,
      strategy: {
        id: "script",
        params: { atr_mult: 2, rr: 2 },
        code: `function onBar(i) { if (i === bars.length - 1) return { action: "buy", stop: close[i] - 0.01 }; }`,
      },
    });
    await getStore().bots.insert(bot);
    expect(await runBuiltinBot(bot)).toBe("waiting for MT5 prices");

    // The sync hands the EA a candles request…
    const lines = (await ingestMt5Report(account, report)).split("\n").filter(Boolean);
    const request = lines.find((l) => l.split("|")[1] === "candles")!;
    expect(request.split("|").slice(1, 5)).toEqual(["candles", "EURUSDm", "3600", "400"]);
    // …and doesn't ask again straight away.
    expect(await ingestMt5Report(account, report)).not.toContain("|candles|");

    // The EA answers with closed bars in broker time (UTC+3 here).
    const now = Math.floor(Date.now() / 1000);
    const serverNow = now + 3 * 3600;
    const last = Math.floor(serverNow / 3600) * 3600 - 3600;
    const bars = Array.from({ length: 300 }, (_, k) => [last - (299 - k) * 3600, 1.1, 1.101, 1.099, 1.1] as [number, number, number, number, number]);
    await ingestMt5Report(account, { ...report, candles: [{ command_id: request.split("|")[0]!, symbol: "EURUSDm", timeframe: 3600, server_time: serverNow, bars }] });

    expect(await runBuiltinBot(bot)).toBe("buy");
    const [trade] = await activeTrades(U, { bot_id: bot.id });
    expect(trade!.sl).toBeCloseTo(1.09); // the script's stop, not ATR
    expect(trade!.tp).toBeCloseTo(1.12); // 2R from that stop
    const [cmd] = await getStore().commands.all({ eq: { type: "open" } });
    expect(cmd!.payload).toMatchObject({ symbol: "EURUSDm", side: "buy" });
  });

  it("closes and reopens a timed script's trade on every new bar", async () => {
    const demo = await derivAccount("timed-token", true, 1000);
    const bot = makeBot({
      broker_account_id: demo.id,
      symbol: "BOOM1000",
      data_symbol: "BOOM1000",
      source: "builtin",
      timeframe: 300,
      strategy: { id: "script", params: { atr_mult: 2, rr: 0 }, code: `function onBar(i) { return { action: "buy", restart: true }; }` },
    });
    await getStore().bots.insert(bot);
    expect(await runBuiltinBot(bot)).toBe("buy");
    const [first] = await activeTrades(U, { bot_id: bot.id });
    // Next bar: the engine sees a new last bar and restarts the trade.
    const fresh = (await getStore().bots.get(bot.id))!;
    await getStore().bots.update(bot.id, { last_bar_epoch: (fresh.last_bar_epoch ?? 0) - 300 });
    expect(await runBuiltinBot((await getStore().bots.get(bot.id))!)).toBe("buy");
    const open = await activeTrades(U, { bot_id: bot.id });
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first!.id);
    expect((await getStore().trades.get(first!.id))!.status).toBe("closed");
  });

  it("tracks positions from other EAs as external trades", async () => {
    const account = await mt5Account({ is_demo: false });
    await ingestMt5Report(account, {
      ...report,
      is_demo: false,
      positions: [{ ticket: "9", symbol: "XAUUSDm", type: "sell", volume: 0.01, price_open: 2400, price_current: 2390, sl: 0, tp: 0, profit: 10, magic: 42, comment: "" }],
    });
    const [trade] = await activeTrades(U);
    expect(trade).toMatchObject({ external: true, symbol: "XAUUSDm", magic: 42, book: "real" });
  });
});

describe("Deriv credentials", () => {
  it("trades a Step Index bot set to ×100 (which Deriv refuses there) at ×750, risking the same money", async () => {
    const seen: number[] = [];
    const original = deps.derivOpen;
    deps.derivOpen = async (cred, order) => {
      seen.push(order.multiplier);
      return original(cred, order);
    };
    try {
      const demo = await derivAccount("step-token", true, 1000);
      const bot = makeBot({ broker_account_id: demo.id, symbol: "stpRNG", data_symbol: "stpRNG", deriv_multiplier: 100 });
      await getStore().bots.insert(bot);
      const s = await processSignal({ bot, source: "tradingview", action: "buy", price: 1000, sl: 999 });
      expect(s.status).toBe("accepted");
      expect(seen).toEqual([750]);
      // $10 risk over a 0.1% stop at ×750 → $13.33 stake (stop-loss capped at the stake).
      expect((await activeTrades(U, { bot_id: bot.id }))[0]!.size).toBeCloseTo(13.33, 1);
      expect((await getStore().bots.get(bot.id))!.deriv_multiplier).toBe(750);
    } finally {
      deps.derivOpen = original;
    }
  });

  it("passes the decrypted token, App ID and account to Deriv calls", async () => {
    const seen: unknown[] = [];
    const original = deps.derivOpen;
    deps.derivOpen = async (cred, order) => {
      seen.push(cred);
      return original(cred, order);
    };
    try {
      const demo = await derivAccount("pat-123", true, 1000);
      const bot = makeBot({ broker_account_id: demo.id });
      await getStore().bots.insert(bot);
      await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1 });
      expect(seen).toEqual([{ token: "pat-123", appId: "12345", accountId: "pat-123" }]);
    } finally {
      deps.derivOpen = original;
    }
  });

  it("a Deriv market missing from the table: asks Deriv which multipliers it allows, then sizes the trade", async () => {
    const original = { open: deps.derivOpen, mult: deps.derivMultipliers };
    const orders: Array<{ multiplier: number; stake: number }> = [];
    let asked = 0;
    deps.derivMultipliers = async () => {
      asked++;
      return [10, 25, 50];
    };
    deps.derivOpen = async (cred, order) => {
      orders.push({ multiplier: order.multiplier, stake: order.stake });
      return original.open(cred, order);
    };
    try {
      const demo = await derivAccount("anymkt", true, 1000);
      const bot = makeBot({ broker_account_id: demo.id, symbol: "frxEURGBP", data_symbol: "frxEURGBP", deriv_multiplier: 0, risk_amount: 20 });
      await getStore().bots.insert(bot);
      // Stop 0.011 from 1.1: ×50 closes 0.022 away (0.9 × that fits), so Automatic picks ×50.
      expect((await processSignal({ bot, source: "tradingview", action: "buy", price: 1.1, sl: 1.089 })).status).toBe("accepted");
      expect(asked).toBe(1);
      expect(orders[0]!.multiplier).toBe(50);
      // $20 over a 1% stop at ×50 → $40 stake.
      expect(orders[0]!.stake).toBeCloseTo(40, 6);
    } finally {
      deps.derivOpen = original.open;
      deps.derivMultipliers = original.mult;
    }
  });

  it("two-candle momentum template: one buy with its own stop / target, then holds it (no close, no second buy)", async () => {
    const { SCRIPT_TEMPLATES } = await import("@/lib/strategies/script-templates");
    const code = SCRIPT_TEMPLATES.find((t) => t.id === "two_candle_momentum")!.code;
    const saved = deps.candles;
    // 250 dojis (no setups), then two bullish candles, the newer body bigger.
    deps.candles = async (_s, g, count) => {
      const now = Math.floor(Date.now() / 1000 / g) * g;
      const out = Array.from({ length: count }, (_, i) => ({ epoch: now - (count - i) * g, open: 1.1, high: 1.1005, low: 1.0995, close: 1.1 }));
      out[count - 2] = { ...out[count - 2]!, open: 1.1, close: 1.1005, high: 1.1006, low: 1.0999 }; // body 0.0005
      out[count - 1] = { ...out[count - 1]!, open: 1.1005, close: 1.1015, high: 1.1016, low: 1.1004 }; // body 0.0010
      return out;
    };
    try {
      const demo = await derivAccount("t2c", true, 1000);
      const bot = makeBot({
        broker_account_id: demo.id,
        timeframe: 900,
        risk_amount: 25,
        strategy: { id: "script", params: { stop_distance: 0.0025, reward_ratio: 2.5, atr_mult: 2, rr: 0 }, code },
      });
      await getStore().bots.insert(bot);
      expect(await runBuiltinBot(bot)).toBe("buy");
      const [trade] = await activeTrades(U, { bot_id: bot.id });
      expect(trade).toMatchObject({ side: "buy" });
      expect(trade!.sl).toBeCloseTo(1.1015 - 0.0025, 6);
      expect(trade!.tp).toBeCloseTo(1.1015 + 0.00625, 6);

      // The same setup seen again with the buy still open: hold it, don't close or add.
      await getStore().bots.update(bot.id, { last_bar_epoch: null });
      expect(await runBuiltinBot((await getStore().bots.get(bot.id))!)).toBe("hold: in a buy trade");
      const open = await activeTrades(U, { bot_id: bot.id });
      expect(open.map((t) => t.id)).toEqual([trade!.id]);
      expect(contracts.filter((c) => c.sold)).toHaveLength(0);
    } finally {
      deps.candles = saved;
    }
  });

  it("runs script bots, and pauses one whose script breaks", async () => {
    const demo = await derivAccount("demo-token", true, 1000);
    const bot = makeBot({
      broker_account_id: demo.id,
      symbol: "R_75",
      data_symbol: "R_75",
      strategy: { id: "script", params: { atr_mult: 2, rr: 0 }, code: `function onBar(i) { if (i === bars.length - 1) return "buy"; }` },
    });
    await getStore().bots.insert(bot);
    expect(await runBuiltinBot(bot)).toBe("buy");
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(1);

    const broken = makeBot({
      id: newId(),
      broker_account_id: demo.id,
      strategy: { id: "script", params: {}, code: `function onBar(i) { return oops; }` },
    });
    await getStore().bots.insert(broken);
    expect(await runBuiltinBot(broken)).toBe("paused: script error");
    expect(await getStore().bots.get(broken.id)).toMatchObject({ status: "paused", paused_reason: expect.stringContaining("oops") });
  });
});

describe("engine verdicts", () => {
  // Signals on the latest candle only, so the engine sees a fresh entry.
  const always = (side: "buy" | "sell") => ({ id: "script", params: { atr_mult: 2, rr: 0 }, code: `function onBar(i) { if (i === bars.length - 1) return "${side}"; }` });

  it("reports a refused order as refused, not as a trade, and remembers it on the bot", async () => {
    const demo = await derivAccount("t", true, 1000);
    await getStore().brokers.update(demo.id, { status: "error", error: "token expired" });
    const bot = makeBot({ source: "builtin", broker_account_id: demo.id, data_symbol: "R_75", strategy: always("buy") });
    await getStore().bots.insert(bot);
    // Engine tick re-syncs Deriv accounts; keep this one failing so the order is refused.
    deps.derivSnapshot = async () => { throw new Error("token expired"); };
    try {
      const report = await runEngineTick();
      const verdict = Object.entries(report.bots).find(([k]) => k.includes(":Test bot"))?.[1];
      expect(verdict).toMatch(/^buy refused: .*not connected/);
      expect((await getStore().bots.get(bot.id))!.last_check).toMatchObject({ result: verdict });
      expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(0);
    } finally {
      deps.derivSnapshot = async (cred) => ({ balance: derivEquity[cred.token] ?? 0, currency: "USD", equity: derivEquity[cred.token] ?? 0, contracts: [] });
    }
  });

  it("records a trade, and keeps that verdict between candles", async () => {
    const demo = await derivAccount("t", true, 1000);
    const bot = makeBot({ source: "builtin", broker_account_id: demo.id, data_symbol: "R_75", strategy: always("buy") });
    await getStore().bots.insert(bot);
    await runEngineTick();
    expect((await getStore().bots.get(bot.id))!.last_check!.result).toBe("buy");
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(1);
    // Between candles the engine only waits; the bot keeps showing the last candle's verdict.
    const report = await runEngineTick();
    expect(Object.values(report.bots)).toContain("waiting for next bar");
    expect((await getStore().bots.get(bot.id))!.last_check!.result).toBe("buy");
  });

  it("marks TradingView bots as waiting for alerts", async () => {
    const bot = makeBot({ source: "tradingview" });
    await getStore().bots.insert(bot);
    await runEngineTick();
    expect((await getStore().bots.get(bot.id))!.last_check!.result).toBe("waiting for TradingView alerts");
  });
});

describe("multi-user isolation", () => {
  it("keeps each user's accounts, bots, trades and limits apart", async () => {
    const a = await derivAccount("tok-a", true, 1000, "user-a");
    const b = await derivAccount("tok-b", true, 1000, "user-b");
    const botA = makeBot({ user_id: "user-a", broker_account_id: a.id });
    const botB = makeBot({ user_id: "user-b", broker_account_id: b.id });
    await getStore().bots.insert(botA);
    await getStore().bots.insert(botB);
    await processSignal({ bot: botA, source: "manual", action: "buy", price: 1.1, sl: 1.089 });

    const userB = forUser("user-b");
    expect((await userB.brokers.all()).map((x) => x.id)).toEqual([b.id]);
    expect(await userB.bots.get(botA.id)).toBeNull();
    expect(await userB.trades.all()).toHaveLength(0);
    expect(await userB.bots.update(botA.id, { name: "hijacked" })).toBeNull();
    await userB.bots.remove(botA.id);
    expect(await getStore().bots.get(botA.id)).not.toBeNull();
    // Inserting through a user's view always stamps that user, whatever the row says.
    const sneaky = await userB.bots.insert(makeBot({ user_id: "user-a" }));
    expect(sneaky.user_id).toBe("user-b");

    expect(await activeTrades("user-a")).toHaveLength(1);
    expect(await activeTrades("user-b")).toHaveLength(0);

    // One user's kill switch doesn't touch anyone else.
    await setKillSwitch("user-a", true);
    expect((await getSettings("user-a")).kill_switch).toBe(true);
    expect((await getSettings("user-b")).kill_switch).toBe(false);
    expect((await getStore().bots.get(botB.id))!.status).toBe("running");

    const report = await runEngineTick();
    expect(report.users).toBe(2);
  });
});

describe("price alerts that trade (demo only)", () => {
  it("place one trade through a running demo bot, with its ATR stop, and never twice for the same alert", async () => {
    const demo = await derivAccount("demo-token", true, 1000);
    const bot = makeBot({ broker_account_id: demo.id, name: "EUR bot" });
    await getStore().bots.insert(bot);
    const alert = { id: "a-1", trade: { bot_id: bot.id, action: "buy" as const } };
    expect(await alertTrade(U, alert)).toBe("Bought with EUR bot");
    expect(await alertTrade(U, alert)).toBe("Already placed");
    const open = await activeTrades(U, { bot_id: bot.id });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ side: "buy", book: "demo" });
    const signals = await getStore().signals.all({ eq: { bot_id: bot.id } });
    expect(signals.map((x) => [x.source, x.external_id, x.status])).toEqual(
      expect.arrayContaining([["alert", "alert:a-1", "accepted"]]),
    );
    expect(await alertTrade(U, { id: "a-2", trade: { bot_id: bot.id, action: "close" } })).toBe("Closed trades with EUR bot");
    expect(await activeTrades(U, { bot_id: bot.id })).toHaveLength(0);
  });

  it("refuse real accounts, paused bots and missing bots, saying why", async () => {
    const real = await derivAccount("real-token", false, 1000);
    const realBot = makeBot({ broker_account_id: real.id, name: "Real bot" });
    await getStore().bots.insert(realBot);
    expect(await alertTrade(U, { id: "a-3", trade: { bot_id: realBot.id, action: "buy" } })).toMatch(/^Not placed: alert trades are for demo accounts only/);
    expect(await activeTrades(U)).toHaveLength(0);
    expect(contracts).toHaveLength(0); // nothing reached the broker

    const demo = await derivAccount("demo-token", true, 1000);
    const paused = makeBot({ broker_account_id: demo.id, status: "paused" });
    await getStore().bots.insert(paused);
    expect(await alertTrade(U, { id: "a-4", trade: { bot_id: paused.id, action: "sell" } })).toBe("Not placed: Bot is paused");
    expect(await alertTrade(U, { id: "a-5", trade: { bot_id: "gone", action: "buy" } })).toBe("Not placed: the bot no longer exists");
    // Another user's bot is "not found", never traded.
    expect(await alertTrade("someone-else", { id: "a-6", trade: { bot_id: paused.id, action: "buy" } })).toBe("Not placed: the bot no longer exists");
  });
});

describe("stop one bot", () => {
  it("pauses that bot and closes only its trades; other bots keep trading", async () => {
    const { stopBot } = await import("@/lib/trading/engine");
    const demo = await derivAccount("stop-one", true, 1000);
    const a = makeBot({ broker_account_id: demo.id, name: "A" });
    const b = makeBot({ broker_account_id: demo.id, name: "B", magic: 770002 });
    await updateSettings(U, { max_trades_per_bot: 1, max_open_trades: 8 });
    await getStore().bots.insert(a);
    await getStore().bots.insert(b);
    expect((await processSignal({ bot: a, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 })).status).toBe("accepted");
    expect((await processSignal({ bot: b, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 })).status).toBe("accepted");

    expect(await stopBot((await getStore().bots.get(a.id))!)).toEqual({ closed: 1, failed: 0 });
    expect((await getStore().bots.get(a.id))!).toMatchObject({ status: "paused", paused_reason: "Stopped by you" });
    expect(await activeTrades(U, { bot_id: a.id })).toHaveLength(0);
    expect((await getStore().bots.get(b.id))!.status).toBe("running");
    expect(await activeTrades(U, { bot_id: b.id })).toHaveLength(1);
    expect((await getSettings(U)).kill_switch).toBe(false);
  });
});
