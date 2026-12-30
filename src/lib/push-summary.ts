import "server-only";

import { appUrl, emailEnabled, noticeEmail, sendEmail } from "@/lib/auth/email";
import type { UserPrefs } from "@/lib/prefs";
import { pushEnabled, sendPush, wants, type PushSender } from "@/lib/push";
import { getSettings, getStore, updateSettings, type Store } from "@/lib/trading/store";
import { isTimeZone, localTime } from "@/lib/timezone";
import type { Book, Bot, BrokerAccount, PushDevice, Settings, Trade } from "@/lib/trading/types";

export { isTimeZone, localTime };

/** Default local hour (24 h clock) the day's summary goes out; each user can choose in Settings. */
export const SUMMARY_HOUR = 21;

const signed = (n: number, currency: string | null) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}${currency ? ` ${currency}` : ""}`;

/**
 * "Demo: 5 trades closed, 3 won, +12.40 USD · 2 open". One line per book with activity today
 * (real money first); null when nothing closed today and nothing is open.
 */
export function summaryText(closedToday: Trade[], open: Trade[], currencyOf: (book: Book) => string | null): string | null {
  const lines: string[] = [];
  for (const book of ["real", "demo"] as const) {
    const closed = closedToday.filter((t) => t.book === book);
    const stillOpen = open.filter((t) => t.book === book).length;
    if (!closed.length && !stillOpen) continue;
    const parts: string[] = [];
    if (closed.length) {
      const won = closed.filter((t) => t.pnl > 0).length;
      const pnl = closed.reduce((s, t) => s + t.pnl, 0);
      parts.push(`${closed.length} trade${closed.length === 1 ? "" : "s"} closed, ${won} won, ${signed(pnl, currencyOf(book))}`);
    } else {
      parts.push("no trades closed");
    }
    if (stillOpen) parts.push(`${stillOpen} open`);
    lines.push(`${book === "real" ? "Real" : "Demo"}: ${parts.join(" · ")}`);
  }
  return lines.length ? lines.join("\n") : null;
}

let inFlight: Promise<number> | null = null;

/**
 * Each evening (from SUMMARY_HOUR in the device's own time zone) one notification per device
 * that wants it, with the day's results. Run by the scheduler every minute; each device gets at
 * most one per local day. Never throws. Returns how many summaries were sent.
 */
export function runDailySummaries(now = new Date(), opts: { store?: Store; send?: PushSender; email?: EmailSender } = {}): Promise<number> {
  inFlight ??= sendDue(now, opts)
    .catch((error) => {
      console.error("[push] daily summaries failed", error);
      return 0;
    })
    .finally(() => (inFlight = null));
  return inFlight;
}

async function sendDue(now: Date, opts: { store?: Store; send?: PushSender; email?: EmailSender }): Promise<number> {
  const canPush = Boolean(opts.send) || pushEnabled();
  const email = opts.email ?? (emailEnabled() ? sendEmail : null);
  if (!canPush && !email) return 0;
  const store = opts.store ?? getStore();
  let devices: PushDevice[] = [];
  if (canPush) {
    try {
      devices = await store.push_devices.all();
    } catch {
      devices = [];
    }
  }
  const prefsCache = new Map<string, Promise<Settings | null>>();
  const settingsOf = (userId: string) => {
    if (!prefsCache.has(userId)) prefsCache.set(userId, getSettings(userId, store).catch(() => null));
    return prefsCache.get(userId)!;
  };

  let sent = 0;
  const texts = new Map<string, string | null>(); // per user, zone and local date
  const text = async (userId: string, tz: string | null | undefined, date: string) => {
    const key = `${userId}|${tz ?? "UTC"}|${date}`;
    if (!texts.has(key)) texts.set(key, await textFor(userId, tz, date, now, store));
    return texts.get(key)!;
  };

  for (const d of devices) {
    if (d.topics?.summary === false) continue;
    const settings = await settingsOf(d.user_id);
    const tz = settings?.prefs.timezone ?? d.timezone;
    const hour = settings?.prefs.summary_hour ?? SUMMARY_HOUR;
    const local = localTime(now, tz);
    if (local.hour < hour || d.summary_sent_on === local.date) continue;
    // Mark first: a slow or failed send must not turn into one summary per minute.
    await store.push_devices.update(d.id, { summary_sent_on: local.date });
    const body = await text(d.user_id, tz, local.date);
    if (!body) continue; // a quiet day: nothing to report
    sent += await sendPush(d.user_id, null, { title: "Today on binaryTrades", body, url: "/dashboard/trades", tag: "daily-summary" }, { store, send: opts.send, only: d.id });
  }

  // Email copies and the weekly report go per user, from their Settings.
  // Checked every 5 minutes (one small read of the settings table), not every minute.
  let users: Settings[] = [];
  if (now.getUTCMinutes() % 5 === 0) {
    const weeklyUsers = new Set(devices.filter((d) => wants(d, "weekly")).map((d) => d.user_id));
    try {
      users = (await store.settings.all()).filter((st) => (st.prefs as Partial<UserPrefs> | null)?.email_alerts || weeklyUsers.has(st.id));
    } catch {
      users = [];
    }
  }
  for (const raw of users) {
    const settings = await settingsOf(raw.id);
    if (!settings) continue;
    const prefs = settings.prefs;
    const userDevices = devices.filter((d) => d.user_id === settings.id);
    const tz = prefs.timezone ?? userDevices[0]?.timezone ?? null;
    const local = localTime(now, tz);
    if (local.hour < prefs.summary_hour) continue;
    const marks = { ...settings.marks };
    const tasks: (() => Promise<void>)[] = [];

    if (prefs.email_alerts && email && marks.summary_email_on !== local.date) {
      marks.summary_email_on = local.date;
      tasks.push(async () => {
        const body = await text(settings.id, tz, local.date);
        if (body) await mailUser(store, settings.id, email, "Today on binaryTrades", body, "/dashboard/trades");
      });
    }
    const weeklyPush = userDevices.filter((d) => wants(d, "weekly"));
    if (local.weekday === 0 && marks.weekly_on !== local.date && (weeklyPush.length || (prefs.email_alerts && email))) {
      marks.weekly_on = local.date;
      tasks.push(async () => {
        const body = await weeklyFor(settings.id, now, store);
        if (!body) return;
        if (weeklyPush.length) sent += await sendPush(settings.id, "weekly", { title: "Your week on binaryTrades", body, url: "/dashboard/trades", tag: "weekly-report" }, { store, send: opts.send, devices: weeklyPush });
        if (prefs.email_alerts && email) await mailUser(store, settings.id, email, "Your week on binaryTrades", body, "/dashboard/trades");
      });
    }
    if (!tasks.length) continue;
    await updateSettings(settings.id, { marks }, store);
    for (const t of tasks) {
      try {
        await t();
      } catch (error) {
        console.warn(`[summary] ${settings.id}: ${(error as Error).message}`);
      }
    }
  }
  return sent;
}

export type EmailSender = (to: string, subject: string, html: string) => Promise<void>;

async function mailUser(store: Store, userId: string, email: EmailSender, title: string, body: string, path: string) {
  const user = await store.users.get(userId);
  if (!user?.email || !user.email_verified_at || user.disabled) return;
  const mail = noticeEmail(title, body, `${appUrl()}${path}`);
  await email(user.email, mail.subject, mail.html);
}

/** The last 7 days per bot and per account, e.g. "Gold M15 (Exness demo): 9 trades, 5 won, +14.20". Null for a quiet week. */
export function weeklyText(closed: Trade[], bots: Pick<Bot, "id" | "name">[], brokers: Pick<BrokerAccount, "id" | "label" | "currency">[]): string | null {
  if (!closed.length) return null;
  const line = (label: string, ts: Trade[], currency: string | null) => {
    const won = ts.filter((t) => t.pnl > 0).length;
    const pnl = ts.reduce((s, t) => s + t.pnl, 0);
    return `${label}: ${ts.length} trade${ts.length === 1 ? "" : "s"}, ${won} won, ${signed(pnl, currency)}`;
  };
  const lines: string[] = [];
  for (const b of brokers) {
    const ts = closed.filter((t) => t.broker_account_id === b.id);
    if (ts.length) lines.push(line(b.label, ts, b.currency || null));
  }
  const byBot = new Map<string, Trade[]>();
  for (const t of closed) if (t.bot_id) byBot.set(t.bot_id, [...(byBot.get(t.bot_id) ?? []), t]);
  const botLines = [...byBot.entries()]
    .map(([id, ts]) => ({ name: bots.find((b) => b.id === id)?.name ?? "Removed bot", ts }))
    .sort((a, b) => b.ts.length - a.ts.length)
    .slice(0, 8)
    .map(({ name, ts }) => line(name, ts, brokers.find((b) => b.id === ts[0]!.broker_account_id)?.currency || null));
  if (botLines.length) lines.push("", "By bot:", ...botLines);
  return lines.join("\n");
}

async function weeklyFor(userId: string, now: Date, store: Store): Promise<string | null> {
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const [closed, bots, brokers] = await Promise.all([
    store.trades.all({ eq: { user_id: userId, status: "closed" }, since: { field: "closed_at", value: since } }),
    store.bots.all({ eq: { user_id: userId } }),
    store.brokers.all({ eq: { user_id: userId } }),
  ]);
  return weeklyText(closed, bots, brokers);
}

async function textFor(userId: string, timeZone: string | null | undefined, date: string, now: Date, store: Store): Promise<string | null> {
  const since = new Date(now.getTime() - 26 * 3_600_000).toISOString(); // covers any zone's "today"
  const [closed, open, brokers] = await Promise.all([
    store.trades.all({ eq: { user_id: userId, status: "closed" }, since: { field: "closed_at", value: since } }),
    store.trades.all({ eq: { user_id: userId, status: "open" } }),
    store.brokers.all({ eq: { user_id: userId } }),
  ]);
  const today = closed.filter((t) => t.closed_at && localTime(new Date(t.closed_at), timeZone).date === date);
  return summaryText(today, open, (book) => singleCurrency(brokers, book));
}

/** The book's currency when all its accounts share one; otherwise none (amounts are still summed). */
function singleCurrency(brokers: BrokerAccount[], book: Book): string | null {
  const currencies = new Set(brokers.filter((b) => (b.is_demo ? "demo" : "real") === book).map((b) => b.currency).filter(Boolean));
  return currencies.size === 1 ? [...currencies][0]! : null;
}
