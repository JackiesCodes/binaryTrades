/** Your data from Settings → Privacy & account: trades as a spreadsheet, or everything as JSON. Never secrets. */
import type { Bot, BrokerAccount, EventLog, PushDevice, Settings, Trade, User } from "@/lib/trading/types";

const COLUMNS = [
  ["opened_at", "Opened (UTC)"],
  ["closed_at", "Closed (UTC)"],
  ["account", "Account"],
  ["book", "Real/Demo"],
  ["bot", "Bot"],
  ["symbol", "Symbol"],
  ["side", "Side"],
  ["size", "Size"],
  ["size_unit", "Unit"],
  ["entry_price", "Entry"],
  ["exit_price", "Exit"],
  ["sl", "Stop loss"],
  ["tp", "Take profit"],
  ["risk_amount", "Risk"],
  ["pnl", "Profit/loss"],
  ["currency", "Currency"],
  ["status", "Status"],
  ["close_reason", "Close reason"],
] as const;

/** One CSV cell: quoted when needed, and never starting like a formula (=, +, -, @) for text. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function tradesCsv(trades: Trade[], bots: Pick<Bot, "id" | "name">[], brokers: Pick<BrokerAccount, "id" | "label" | "currency">[]): string {
  const bot = new Map(bots.map((b) => [b.id, b.name]));
  const acct = new Map(brokers.map((b) => [b.id, b]));
  const rows = [...trades]
    .sort((a, b) => a.opened_at.localeCompare(b.opened_at))
    .map((t) => {
      const a = t.broker_account_id ? acct.get(t.broker_account_id) : undefined;
      const v: Record<(typeof COLUMNS)[number][0], unknown> = {
        ...t,
        account: a?.label ?? "",
        bot: t.bot_id ? (bot.get(t.bot_id) ?? "Removed bot") : t.external ? "Outside binaryTrades" : "Manual",
        currency: a?.currency ?? "",
      };
      return COLUMNS.map(([k]) => csvCell(v[k])).join(",");
    });
  // A byte-order mark so Excel opens it as UTF-8.
  return "\uFEFF" + [COLUMNS.map(([, h]) => h).join(","), ...rows].join("\r\n") + "\r\n";
}

export interface ExportInput {
  user: User;
  settings: Settings;
  brokers: BrokerAccount[];
  bots: Bot[];
  trades: Trade[];
  logs: EventLog[];
  devices: PushDevice[];
}

/** Everything about the account, without passwords, broker keys, webhook passphrases or push keys. */
export function exportAll(d: ExportInput) {
  const { password_hash: _p, session_version: _v, ...user } = d.user;
  const { marks: _m, ...settings } = d.settings;
  return {
    exported_at: new Date().toISOString(),
    note: "Your binaryTrades data. Broker keys, passwords and webhook passphrases are left out on purpose.",
    profile: user,
    settings,
    broker_accounts: d.brokers.map(({ encrypted_token: _t, ...b }) => b),
    bots: d.bots.map(({ webhook_passphrase: _w, ...b }) => b),
    trades: d.trades,
    logs: d.logs,
    notification_devices: d.devices.map(({ endpoint: _e, p256dh: _k, auth: _a, ...x }) => x),
  };
}
