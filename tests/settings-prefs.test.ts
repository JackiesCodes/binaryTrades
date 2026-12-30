import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

let cookie: string | undefined;
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => (cookie ? { value: cookie } : undefined) }) }));

import { GET as EXPORT_ALL } from "@/app/api/export/all/route";
import { GET as EXPORT_TRADES } from "@/app/api/export/trades/route";
import { PATCH } from "@/app/api/settings/route";
import { NextResponse } from "next/server";
import { noteSignIn } from "@/lib/auth/new-device";
import { createSessionToken } from "@/lib/auth/session";
import { createUser } from "@/lib/auth/users";
import { csvCell, tradesCsv } from "@/lib/export";
import { DEFAULT_PREFS, inQuietHours, limitsFor, mergePrefs, prefsOf } from "@/lib/prefs";
import { pushForLog } from "@/lib/push";
import { runDailySummaries, weeklyText } from "@/lib/push-summary";
import { tradingDay } from "@/lib/timezone";
import { watchBrokers } from "@/lib/trading/broker-watch";
import { encryptSecret } from "@/lib/secrets";
import { activeTrades, deps, processSignal, runEngineTick } from "@/lib/trading/engine";
import { getSettings, getStore, newId, nowIso, resetStore, updateSettings } from "@/lib/trading/store";
import type { Bot, BrokerAccount, PushDevice, Trade } from "@/lib/trading/types";

beforeEach(() => {
  process.env.DATA_FILE = join(mkdtempSync(join(tmpdir(), "bt-prefs-")), "store.json");
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.RESEND_API_KEY;
  process.env.SESSION_SECRET = "test-session-secret-0123456789";
  resetStore();
  cookie = undefined;
});

async function signIn(email = "ann@example.com") {
  const user = await createUser({ email, password: "a long password" });
  cookie = (await createSessionToken(user.id, user.session_version)).value;
  return user;
}

const req = (body: unknown) => new Request("http://x/api/settings", { method: "PATCH", body: JSON.stringify(body) });

describe("prefs helpers", () => {
  it("fills in defaults and merges partial changes", () => {
    expect(prefsOf(null)).toEqual(DEFAULT_PREFS);
    const p = mergePrefs(prefsOf({ summary_hour: 18 }), { bot_defaults: { trail: true } });
    expect(p.summary_hour).toBe(18);
    expect(p.bot_defaults).toMatchObject({ trail: true, timeframe: DEFAULT_PREFS.bot_defaults.timeframe, start_paused: true });
  });

  it("quiet hours may run past midnight", () => {
    expect(inQuietHours({ from: 22, to: 7 }, 23)).toBe(true);
    expect(inQuietHours({ from: 22, to: 7 }, 3)).toBe(true);
    expect(inQuietHours({ from: 22, to: 7 }, 7)).toBe(false);
    expect(inQuietHours({ from: 12, to: 14 }, 13)).toBe(true);
    expect(inQuietHours(null, 3)).toBe(false);
  });

  it("an account's own limits apply only when per-account limits are on", () => {
    const group = { daily_loss_limit: 250, max_drawdown_percent: 15 };
    const p = prefsOf({ account_limits: { a: { daily_loss_limit: 20, max_drawdown_percent: 5 } } });
    expect(limitsFor(p, "a", group)).toBe(group);
    expect(limitsFor({ ...p, per_account_limits: true }, "a", group)).toEqual({ daily_loss_limit: 20, max_drawdown_percent: 5 });
    expect(limitsFor({ ...p, per_account_limits: true }, "b", group)).toBe(group);
  });

  it("the trading day follows the chosen time zone", () => {
    const at = new Date("2026-12-30T23:30:00Z");
    expect(tradingDay(null, at)).toBe("2026-12-30");
    expect(tradingDay("Africa/Gaborone", at)).toBe("2026-12-31");
  });
});

describe("PATCH /api/settings prefs", () => {
  it("saves choices, keeps the rest, and refuses bad values", async () => {
    const user = await signIn();
    let res = await PATCH(req({ prefs: { timezone: "Africa/Gaborone", summary_hour: 19, quiet_hours: { from: 22, to: 6 } } }), {} as never);
    expect(res.status).toBe(200);
    res = await PATCH(req({ prefs: { email_alerts: true } }), {} as never);
    const s = await getSettings(user.id);
    expect(s.prefs).toMatchObject({ timezone: "Africa/Gaborone", summary_hour: 19, quiet_hours: { from: 22, to: 6 }, email_alerts: true });

    expect((await PATCH(req({ prefs: { timezone: "Mars/Olympus" } }), {} as never)).status).toBe(400);
    expect((await PATCH(req({ prefs: { summary_hour: 24 } }), {} as never)).status).toBe(400);
    expect((await PATCH(req({ prefs: { dashboard_open: "someone-elses-account" } }), {} as never)).status).toBe(400);
    expect((await PATCH(req({ prefs: { bot_defaults: { risk_percent: 9 } } }), {} as never)).status).toBe(400);
  });

  it("drops per-account limits for accounts that aren't yours", async () => {
    const user = await signIn();
    await getStore().brokers.insert({ id: "mine", user_id: user.id, label: "Mine", is_demo: true } as never);
    await PATCH(req({ prefs: { account_limits: { mine: { daily_loss_limit: 10, max_drawdown_percent: 5 }, theirs: { daily_loss_limit: 1, max_drawdown_percent: 1 } } } }), {} as never);
    expect(Object.keys((await getSettings(user.id)).prefs.account_limits)).toEqual(["mine"]);
  });
});

describe("per-account limits in the engine", () => {
  const token = (t: string) => t;
  let equity: Record<string, number> = {};
  deps.derivSnapshot = async (cred) => ({ balance: equity[cred.token] ?? 0, currency: "USD", equity: equity[cred.token] ?? 0, contracts: [] });
  deps.derivOpen = async (_c, o) => ({ contract_id: newId(), buy_price: o.stake, entry_spot: 1.1 });

  async function account(userId: string, t: string, eq: number): Promise<BrokerAccount> {
    equity[t] = eq;
    const a = {
      id: newId(), user_id: userId, kind: "deriv", label: `Deriv ${t}`, status: "connected", login: t, server: null, currency: "USD", balance: eq, equity: eq,
      is_demo: true, encrypted_token: encryptSecret(token(t)), app_id: "12345", bridge_key_hash: null, last_sync_at: nowIso(), error: null, created_at: nowIso(),
    } as BrokerAccount;
    await getStore().brokers.insert(a);
    return a;
  }
  const bot = (userId: string, broker: string): Bot =>
    ({
      id: newId(), user_id: userId, name: `bot-${broker.slice(0, 4)}`, source: "tradingview", broker_account_id: broker, symbol: "frxEURUSD", data_symbol: "frxEURUSD",
      price_source: "deriv", timeframe: 3600, strategy: null, status: "running", paused_reason: null, risk_percent: 1, deriv_multiplier: 100, magic: 1,
      webhook_passphrase: "x", last_bar_epoch: null, last_signal_at: null, created_at: nowIso(),
    }) as Bot;

  it("a loss on one account pauses only that account's bots", async () => {
    equity = {};
    const u = (await createUser({ email: "pa@example.com", password: "a long password" })).id;
    const a = await account(u, "acct-a", 1000);
    const b = await account(u, "acct-b", 1000);
    const botA = bot(u, a.id);
    const botB = bot(u, b.id);
    await getStore().bots.insert(botA);
    await getStore().bots.insert(botB);
    const s = await getSettings(u);
    await updateSettings(u, { daily_loss_limit: 500, prefs: { ...s.prefs, per_account_limits: true, account_limits: { [a.id]: { daily_loss_limit: 50, max_drawdown_percent: 0 } } } });

    await runEngineTick();
    equity["acct-a"] = 940; // −60 on A: over its own 50, far under the group's 500
    await runEngineTick();
    expect((await getStore().bots.get(botA.id))!.status).toBe("paused");
    expect((await getStore().bots.get(botA.id))!.paused_reason).toMatch(/Deriv acct-a/);
    expect((await getStore().bots.get(botB.id))!.status).toBe("running");

    // B still trades; A's new orders are refused by its own limit.
    expect((await processSignal({ bot: botB, source: "tradingview", action: "buy", price: 1.1, sl: 1.09 })).status).toBe("accepted");
    expect(await activeTrades(u, { bot_id: botB.id })).toHaveLength(1);
  });
});

describe("broker disconnected", () => {
  const t0 = Date.parse("2026-12-30T10:00:00Z");
  const b = { id: "b1", label: "Exness MT5", status: "error" as const, error: "timeout", last_sync_at: "2026-12-30T09:59:00Z" };

  it("tells once after 10 minutes, and once when it's back", () => {
    let r = watchBrokers([b], undefined, t0);
    expect(r.warn).toHaveLength(0);
    r = watchBrokers([b], r.next, t0 + 9 * 60_000);
    expect(r.warn).toHaveLength(0);
    r = watchBrokers([b], r.next, t0 + 10 * 60_000);
    expect(r.warn[0]!.message).toMatch(/^Broker disconnected: Exness MT5 hasn't answered for 10 minutes \(timeout\)/);
    r = watchBrokers([b], r.next, t0 + 20 * 60_000);
    expect(r.warn).toHaveLength(0);
    r = watchBrokers([{ ...b, status: "connected" }], r.next, t0 + 21 * 60_000);
    expect(r.back[0]!.message).toBe("Exness MT5 is answering again");
    expect(r.next).toEqual({});
  });

  it("a new account still being set up is not a disconnection", () => {
    const r = watchBrokers([{ ...b, status: "waiting", last_sync_at: null }], undefined, t0);
    expect(r.next).toEqual({});
  });
});

describe("notifications follow Settings", () => {
  const sent: string[] = [];
  const send = async (d: PushDevice) => void sent.push(d.id);
  const mails: Array<{ to: string; subject: string }> = [];
  const email = async (to: string, subject: string) => void mails.push({ to, subject });

  async function setup(prefs: Partial<typeof DEFAULT_PREFS>) {
    sent.length = 0;
    mails.length = 0;
    const user = await createUser({ email: "q@example.com", password: "a long password" });
    const s = await getSettings(user.id);
    await updateSettings(user.id, { prefs: { ...s.prefs, ...prefs } });
    await getStore().push_devices.insert({
      id: "phone", user_id: user.id, endpoint: "e", p256dh: "k", auth: "a", topics: { alerts: true, trades: true }, label: null,
      created_at: nowIso(), last_sent_at: null, timezone: "UTC",
    });
    return user.id;
  }

  it("quiet hours hold back trades but not problems", async () => {
    const u = await setup({ quiet_hours: { from: 22, to: 7 } });
    const night = new Date("2026-12-30T23:00:00Z");
    const store = getStore();
    await pushForLog("trade", "DERIV BUY frxEURUSD", u, null, store, { send, now: night });
    expect(sent).toHaveLength(0);
    await store.logs.insert({ id: newId(), user_id: u, level: "error", message: "Engine error: x", bot_id: null, context: null, created_at: nowIso() });
    await pushForLog("error", "Engine error: x", u, null, store, { send, now: night });
    expect(sent).toEqual(["phone"]);
    await pushForLog("trade", "DERIV BUY frxEURUSD", u, null, store, { send, now: new Date("2026-12-30T12:00:00Z") });
    expect(sent).toEqual(["phone", "phone"]);
  });

  it("problems are also emailed when email copies are on (confirmed email only)", async () => {
    const u = await setup({ email_alerts: true });
    const store = getStore();
    await store.logs.insert({ id: newId(), user_id: u, level: "error", message: "Engine error: y", bot_id: null, context: null, created_at: nowIso() });
    await pushForLog("error", "Engine error: y", u, null, store, { send, email });
    expect(mails).toEqual([{ to: "q@example.com", subject: "Needs your attention · binaryTrades" }]);
    await pushForLog("trade", "DERIV BUY frxEURUSD", u, null, store, { send, email });
    expect(mails).toHaveLength(1); // trades aren't emailed
  });

  it("the daily summary goes at the chosen hour in the chosen zone, and the weekly report on Sunday", async () => {
    const u = await setup({ summary_hour: 18, timezone: "Africa/Gaborone", email_alerts: true });
    const store = getStore();
    await store.push_devices.update("phone", { topics: { alerts: true, trades: true, weekly: true } });
    await store.brokers.insert({ id: "bx", user_id: u, label: "Deriv demo", is_demo: true, currency: "USD" } as never);
    await store.trades.insert({ id: newId(), user_id: u, book: "demo", status: "closed", pnl: 4, symbol: "R_75", broker_account_id: "bx", closed_at: "2027-01-03T08:00:00Z" } as Trade);
    // Sunday 3 Jan 2027, 17:55 in Gaborone (UTC+2): not yet.
    expect(await runDailySummaries(new Date("2027-01-03T15:55:00Z"), { send, email })).toBe(0);
    // 18:00: the summary and the weekly report, by push and by email.
    expect(await runDailySummaries(new Date("2027-01-03T16:00:00Z"), { send, email })).toBe(2);
    expect(mails.map((m) => m.subject).sort()).toEqual(["Today on binaryTrades · binaryTrades", "Your week on binaryTrades · binaryTrades"]);
    expect(await runDailySummaries(new Date("2027-01-03T16:05:00Z"), { send, email })).toBe(0);
    expect(mails).toHaveLength(2);
  });

  it("weekly text: per account, then per bot", () => {
    const t = (pnl: number, bot: string | null) => ({ pnl, bot_id: bot, broker_account_id: "a" }) as Trade;
    expect(weeklyText([t(5, "x"), t(-2, "x"), t(1, null)], [{ id: "x", name: "Gold M15" }], [{ id: "a", label: "Exness demo", currency: "USD" }])).toBe(
      "Exness demo: 3 trades, 2 won, +4.00 USD\n\nBy bot:\nGold M15: 2 trades, 1 won, +3.00 USD",
    );
    expect(weeklyText([], [], [])).toBeNull();
  });
});

describe("new sign-in email", () => {
  it("the first browser is just remembered; a new one sends an email", async () => {
    const user = await createUser({ email: "s@example.com", password: "a long password" });
    const mails: string[] = [];
    const email = async (_to: string, subject: string) => void mails.push(subject);
    const ua = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
    const login = (c?: string) => new Request("http://x/api/auth/login", { headers: { "user-agent": ua, ...(c ? { cookie: `bt_dev=${c}` } : {}) } });

    const r1 = NextResponse.json({});
    expect(await noteSignIn(login(), r1, user, { email })).toEqual({ isNew: true, emailed: false });
    const id = r1.cookies.get("bt_dev")!.value;
    expect(await noteSignIn(login(id), NextResponse.json({}), user, { email })).toEqual({ isNew: false, emailed: false });
    expect(await noteSignIn(login(), NextResponse.json({}), user, { email })).toEqual({ isNew: true, emailed: true });
    expect(mails).toEqual(["New sign-in to your binaryTrades account"]);

    const s = await getSettings(user.id);
    await updateSettings(user.id, { prefs: { ...s.prefs, signin_alert: false } });
    expect(await noteSignIn(login(), NextResponse.json({}), user, { email })).toEqual({ isNew: true, emailed: false });
  });
});

describe("downloads", () => {
  it("CSV cells are quoted and can't run as formulas", () => {
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(-3.5)).toBe("-3.5");
    expect(csvCell(null)).toBe("");
  });

  it("trades CSV names the account and bot", () => {
    const csv = tradesCsv(
      [{ id: "t", opened_at: "2026-12-01T00:00:00Z", closed_at: null, broker_account_id: "a", bot_id: "x", book: "demo", symbol: "R_75", side: "buy", size: 1, pnl: 2 } as Trade],
      [{ id: "x", name: "Vol bot" }],
      [{ id: "a", label: "Deriv demo", currency: "USD" }],
    );
    const [head, row] = csv.replace("\uFEFF", "").split("\r\n");
    expect(head!.startsWith("Opened (UTC),Closed (UTC),Account,Real/Demo,Bot,Symbol")).toBe(true);
    expect(row).toContain("Deriv demo,demo,Vol bot,R_75,buy,1");
  });

  it("everything leaves out passwords, broker keys, webhook passphrases and push keys", async () => {
    const user = await signIn();
    await getStore().brokers.insert({ id: "k", user_id: user.id, label: "Deriv", encrypted_token: "SECRET-TOKEN", is_demo: true } as never);
    await getStore().bots.insert({ id: "bt", user_id: user.id, name: "b", webhook_passphrase: "SECRET-PASS" } as never);
    await getStore().push_devices.insert({ id: "pd", user_id: user.id, endpoint: "SECRET-ENDPOINT", p256dh: "SECRET-P", auth: "SECRET-A", topics: { alerts: true, trades: true }, label: null, created_at: nowIso(), last_sent_at: null });
    const res = await EXPORT_ALL(new Request("http://x/api/export/all"), {} as never);
    const text = await res.text();
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="binarytrades-data-/);
    expect(text).not.toMatch(/SECRET|password_hash/);
    expect(JSON.parse(text)).toMatchObject({ profile: { email: "ann@example.com" }, broker_accounts: [{ label: "Deriv" }], bots: [{ name: "b" }] });

    const csv = await EXPORT_TRADES(new Request("http://x/api/export/trades"), {} as never);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
  });

  it("downloads need a signed-in user", async () => {
    expect((await EXPORT_ALL(new Request("http://x/api/export/all"), {} as never)).status).toBe(401);
  });
});
