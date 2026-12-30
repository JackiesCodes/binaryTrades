/**
 * The user's own choices from Settings, stored with their Risk Guard settings (settings.prefs).
 * Shared by the server and the browser: plain data and pure helpers only.
 *
 * Device-only choices (theme, data saver, refresh, amount format) live in the browser instead:
 * see lib/theme.ts and lib/device-prefs.ts.
 */
import { z } from "zod";

export interface AccountLimits {
  daily_loss_limit: number;
  max_drawdown_percent: number;
}

export interface BotDefaults {
  /** Candle size in seconds. */
  timeframe: number;
  /** Fixed amount per trade; null = risk_percent of the account. */
  risk_amount: number | null;
  risk_percent: number;
  /** Protect profits (break-even then trail at 1R) switched on for new bots. */
  trail: boolean;
  /** New bots wait for Start instead of trading straight away. */
  start_paused: boolean;
}

export interface UserPrefs {
  /** IANA zone for the trading day, daily summary, weekly report and new bots' trading hours. Null = each device's own. */
  timezone: string | null;
  /** Email when the account is signed in on a new device or browser. */
  signin_alert: boolean;
  /** Email copies of problems, broker disconnections, the daily summary and the weekly report. */
  email_alerts: boolean;
  /** Local hour (0–23) the daily summary goes out. */
  summary_hour: number;
  /** No trade or price-alert notifications between these local hours (problems still come). Null = off. */
  quiet_hours: { from: number; to: number } | null;
  /** Each account gets its own daily loss and drawdown limit instead of one for the whole real / demo group. */
  per_account_limits: boolean;
  /** Per-account limits by broker account id; accounts without an entry use the group's numbers. */
  account_limits: Record<string, AccountLimits>;
  bot_defaults: BotDefaults;
  /** Ask before a manual order on a real-money account. */
  confirm_real_orders: boolean;
  /** Which accounts the dashboard opens on: the last choice, all demo, all real, or an account id. */
  dashboard_open: string;
}

export const DEFAULT_PREFS: UserPrefs = {
  timezone: null,
  signin_alert: true,
  email_alerts: false,
  summary_hour: 21,
  quiet_hours: null,
  per_account_limits: false,
  account_limits: {},
  bot_defaults: { timeframe: 3600, risk_amount: null, risk_percent: 1, trail: false, start_paused: true },
  confirm_real_orders: true,
  dashboard_open: "last",
};

const hour = z.number().int().min(0).max(23);
const limits = z.object({ daily_loss_limit: z.number().min(0).max(1e9), max_drawdown_percent: z.number().min(0).max(100) });

/** What PATCH /api/settings accepts under `prefs`: every key optional, merged into what's stored. */
export const prefsPatchSchema = z
  .object({
    timezone: z.string().min(1).max(64).nullable(),
    signin_alert: z.boolean(),
    email_alerts: z.boolean(),
    summary_hour: hour,
    quiet_hours: z.object({ from: hour, to: hour }).refine((q) => q.from !== q.to, "Start and end must differ").nullable(),
    per_account_limits: z.boolean(),
    account_limits: z.record(z.string().min(1).max(64), limits),
    bot_defaults: z
      .object({
        timeframe: z.number().int().positive().max(86400 * 7),
        risk_amount: z.number().positive().max(1_000_000).nullable(),
        risk_percent: z.number().min(0.1).max(5),
        trail: z.boolean(),
        start_paused: z.boolean(),
      })
      .partial(),
    confirm_real_orders: z.boolean(),
    dashboard_open: z.string().min(1).max(64),
  })
  .partial();

export type PrefsPatch = z.infer<typeof prefsPatchSchema>;

/** Stored prefs (possibly old or partial) with defaults filled in. */
export function prefsOf(stored: Partial<UserPrefs> | null | undefined): UserPrefs {
  const p = stored ?? {};
  return {
    ...DEFAULT_PREFS,
    ...p,
    account_limits: { ...(p.account_limits ?? {}) },
    bot_defaults: { ...DEFAULT_PREFS.bot_defaults, ...(p.bot_defaults ?? {}) },
  };
}

export function mergePrefs(current: UserPrefs, patch: PrefsPatch): UserPrefs {
  return prefsOf({
    ...current,
    ...patch,
    bot_defaults: { ...current.bot_defaults, ...(patch.bot_defaults ?? {}) },
    account_limits: patch.account_limits ?? current.account_limits,
  } as Partial<UserPrefs>);
}

/** "Protect profits" as switched on by the bot defaults: break-even at +1R, then trail 1R behind. */
export const DEFAULT_TRAIL = { start_r: 1, distance_r: 1, no_target: false } as const;

/** Whether `hour` (local) falls in the quiet hours; they may run past midnight (22 → 7). */
export function inQuietHours(q: UserPrefs["quiet_hours"], hourNow: number): boolean {
  if (!q || q.from === q.to) return false;
  return q.from < q.to ? hourNow >= q.from && hourNow < q.to : hourNow >= q.from || hourNow < q.to;
}

/** The limits that apply to one account: its own when per-account limits are on and set, else the group's. */
export function limitsFor(prefs: UserPrefs, accountId: string, group: AccountLimits): AccountLimits {
  if (!prefs.per_account_limits) return group;
  return prefs.account_limits[accountId] ?? group;
}
