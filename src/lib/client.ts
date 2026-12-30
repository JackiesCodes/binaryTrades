// Browser-side helpers shared by the dashboard pages.

import { roundAmounts } from "@/lib/device-prefs";

const MESSAGES: Record<string, string> = {
  UNAUTHENTICATED: "Your session expired — please sign in again.",
  WRONG_EMAIL_OR_PASSWORD: "That email and password don't match an account.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Wait a few minutes and try again.",
  EMAIL_TAKEN: "There's already an account with that email. Sign in instead, or reset your password.",
  INVALID_EMAIL: "Enter a valid email address.",
  ACCEPT_TERMS: "Please accept the Terms and the Risk Disclosure to continue.",
  SIGNUPS_CLOSED: "New sign-ups are paused right now. Please check back soon.",
  INVALID_LINK: "This link is invalid or has expired. Request a new one.",
  RESET_UNAVAILABLE: "Password reset by email isn't available yet. Contact support to regain access.",
  EMAIL_UNAVAILABLE: "Email sending isn't set up yet.",
  EMAIL_FAILED: "We couldn't send the email. Try again in a minute.",
  EMAIL_NOT_VERIFIED: "Confirm your email address first — check your inbox for the link.",
  ADD_EMAIL_FIRST: "Add your email address on the Account page first.",
  LAST_ADMIN: "You're the only administrator. Make someone else an admin before deleting this account.",
  ADMIN_ONLY: "Only administrators can do that.",
  CANNOT_CHANGE_YOURSELF: "You can't change your own access here.",
  UNKNOWN_BROKER: "That broker account no longer exists.",
  UNKNOWN_STRATEGY: "Pick a strategy for this bot.",
  KILL_SWITCH_ON: "Release the kill switch before starting bots.",
  CLOSE_TRADES_BEFORE_SWITCHING_ACCOUNT: "Close this bot's open positions before moving it to another account.",
  BOT_NEEDS_BROKER: "Choose a broker account for this bot first.",
  CHALLENGE_DEMO_ONLY: "Challenges only run on demo accounts.",
  CHALLENGE_RUNNING: "This bot already has a challenge running.",
  NO_CHALLENGE_RUNNING: "This bot has no challenge running.",
  STOP_CHALLENGE_FIRST: "Stop the challenge before switching this bot's account.",
  BROKER_NOT_CONNECTED: "That broker account isn't connected right now.",
  NO_EQUITY: "That account has no balance to trade with.",
  CLOSE_TRADES_FIRST: "Close the open trades on this account first.",
  DERIV_TOKEN_REJECTED: "Deriv did not accept that token and App ID.",
  DERIV_NO_OPTIONS_ACCOUNTS: "That token has no active Deriv Options account. Open one in Deriv (demo or real), then connect again.",
  DERIV_ALREADY_CONNECTED: "Every Deriv account this token can reach is already connected.",
  MARKET_DATA_UNAVAILABLE: "Could not download market data from Deriv.",
  NOT_ENOUGH_HISTORY: "Not enough price history for that market/timeframe.",
  CLOSE_FAILED: "The broker refused to close the trade.",
  WRONG_PASSWORD: "Wrong password.",
  WRONG_CURRENT_PASSWORD: "Your current password is not correct.",
  PASSWORD_TOO_SHORT: "Use at least 10 characters for the new password.",
  PASSWORD_UNCHANGED: "The new password must be different from the current one.",
  SCRIPT_REQUIRED: "Write or paste a script first.",
  NOT_A_SCRIPT_BOT: "Only script bots have a script to edit.",
  BOT_NOT_FOUND: "That bot no longer exists.",
};

export class ApiError extends Error {}

/** Names and allowed values for fields the API can reject, so "Invalid request" says what to fix. */
const FIELD_HINTS: Record<string, string> = {
  risk_percent: "Risk per trade (%): between 0.1 and 5. For a dollar amount, use Fixed $",
  risk_amount: "Fixed risk per trade: an amount above 0",
  deriv_multiplier: "Trade size: Automatic, or a Deriv multiplier of at least 1",
  timeframe: "Timeframe",
  data_symbol: "Market",
  symbol: "Symbol",
  name: "Bot name: 1–60 characters",
  params: "Script settings: numbers only",
  strategy_params: "Strategy settings: numbers only",
  script: "Script: up to 50,000 characters",
  code: "Script: up to 50,000 characters",
  broker_account_id: "Broker account",
  cost_percent: "Cost per trade (%): between 0 and 1",
  hours: "Time limit: 1–72 hours",
  target_multiple: "Target: between ×1.1 and ×10",
};

export function invalidFieldsMessage(fields: Record<string, string[]>): string {
  const names = Object.keys(fields);
  if (!names.length) return "Some values weren't accepted. Check the form and try again.";
  return `Please check: ${names.map((f) => FIELD_HINTS[f] ?? `${f} (${fields[f]?.[0] ?? "invalid"})`).join("; ")}.`;
}

export async function api<T = unknown>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  let data: unknown = {};
  const text = await res.text().catch(() => null);
  if (text === null) throw new ApiError("The connection dropped before the server finished answering. Try again.");
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      // A cut-off or non-JSON answer (flaky mobile connection, a proxy page): never hand it back as data.
      if (res.ok) throw new ApiError("Couldn't read the server's answer. Check your connection and try again.");
    }
  }
  if (res.status === 401 && (data as { error?: string }).error === "UNAUTHENTICATED") {
    // Clear a cookie that is signed but no longer valid (password changed elsewhere), then sign in again.
    clearCachedState();
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
  }
  if (!res.ok) {
    const code = (data as { error?: string }).error ?? `HTTP_${res.status}`;
    const details = (data as { details?: unknown }).details;
    if ((code === "SCRIPT_ERROR" || code === "BROKER_REJECTED" || code === "BAD_MULTIPLIER" || code.startsWith("ALERT_TRADE")) && typeof details === "string") throw new ApiError(details);
    if (code === "INVALID_REQUEST" && details && typeof details === "object") throw new ApiError(invalidFieldsMessage(details as Record<string, string[]>));
    const extra = typeof details === "string" ? ` (${details})` : "";
    throw new ApiError((MESSAGES[code] ?? (data as { reason?: string }).reason ?? code) + extra);
  }
  return data as T;
}

/**
 * A broker account's name for dropdowns: its label, plus the platform and Demo/Real only when the
 * label doesn't already say so (e.g. "Deriv Demo DOT92728223", not "… · Deriv · Demo"). Demo/Real
 * always comes from the account itself, never from its name.
 */
/** Short name of a broker platform, for labels. */
/** Where the dashboard keeps its last data on this device, so the next visit opens instantly. */
export const CACHE_KEY = "bt:state:v1";

/** Forget this device's copy of the dashboard (signing out, signing in as someone else). */
export function clearCachedState() {
  try {
    localStorage.removeItem(CACHE_KEY);
    localStorage.removeItem("bt:scope");
  } catch {
    // nothing to clear
  }
}

export function brokerKindName(kind: string): string {
  return (
    { deriv: "Deriv", mt5: "MT5", metaapi: "MT5", metarpc: "MT5", ctrader: "cTrader", oanda: "OANDA", tradelocker: "TradeLocker", binance: "Binance", bybit: "Bybit" } as Record<string, string>
  )[kind] ?? kind;
}

/** Brokers that name markets their own way (everything except Deriv), so bots need the broker's symbol. */
export function usesOwnSymbols(kind: string | undefined): boolean {
  return Boolean(kind) && kind !== "deriv";
}

/** The broker's likely name for a market binaryTrades knows by its Deriv code (frxEURUSD, cryBTCUSD). */
export function brokerSymbolFor(kind: string | undefined, dataSymbol: string): string {
  const m = /^(frx|cry)(.+)$/.exec(dataSymbol);
  if (!m) return "";
  const s = m[2]!;
  if (kind === "oanda") return m[1] === "frx" && s.length === 6 ? `${s.slice(0, 3)}_${s.slice(3)}` : "";
  if (kind === "binance" || kind === "bybit") return m[1] === "cry" ? s.replace(/USD$/, "USDT") : "";
  return s;
}

/** Where to look up the exact symbol name on each platform. */
export const SYMBOL_HINTS: Record<string, string> = {
  mt5: "As in your MT5 Market Watch, e.g. EURUSD or EURUSDm on Exness.",
  metaapi: "As in your MT5 Market Watch, e.g. EURUSD or EURUSDm on Exness.",
  metarpc: "As in your MT5 Market Watch, e.g. EURUSD or EURUSDm on Exness.",
  ctrader: "As in cTrader's symbol list, e.g. EURUSD or XAUUSD.",
  oanda: "OANDA's instrument name with an underscore, e.g. EUR_USD or XAU_USD.",
  tradelocker: "As in TradeLocker, e.g. EURUSD or XAUUSD.",
  binance: "The USDⓈ-M futures pair, e.g. BTCUSDT.",
  bybit: "The USDT perpetual, e.g. BTCUSDT.",
};

export function brokerOptionLabel(b: { label: string; kind: string; is_demo: boolean }, withKind = false): string {
  const name = b.label.toLowerCase();
  const parts = [b.label];
  const kind = brokerKindName(b.kind);
  if (withKind && !name.includes(kind.toLowerCase())) parts.push(kind);
  const book = b.is_demo ? "Demo" : "Real";
  if (!name.includes(book.toLowerCase())) parts.push(book);
  return parts.join(" · ");
}

export function money(value: number | null | undefined, currency = "USD", signed = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const symbol = currency === "USD" ? "$" : `${currency} `;
  // Settings → Appearance & data: "rounded" drops the cents from 1,000 up on phones.
  const digits = Math.abs(value) >= 1000 && roundAmounts() ? 0 : 2;
  const abs = new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(value));
  const sign = value < 0 ? "-" : signed && value > 0 ? "+" : "";
  return `${sign}${symbol}${abs}`;
}

export function pct(value: number | null | undefined, digits = 1, signed = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${signed && value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

export function price(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const digits = value >= 1000 ? 2 : value >= 10 ? 3 : 5;
  return value.toFixed(digits);
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function pnlClass(value: number | null | undefined): string {
  if (!value) return "text-muted-foreground";
  return value > 0 ? "text-profit" : "text-loss";
}

/** "just now", "3 min ago", "2 h ago", or the clock time for anything older than a day. */
export function updatedLabel(at: number | null, now: number): string {
  if (at === null) return "not yet";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleString();
}
