import "server-only";

import { activeTrades, bookEquity } from "@/lib/trading/engine";
import { forUser, getSettings } from "@/lib/trading/store";
import type { Book, Bot, BrokerAccount, EquityPoint, EventLog, Settings, Signal, Trade, User } from "@/lib/trading/types";

export type PublicBroker = Omit<BrokerAccount, "encrypted_token" | "bridge_key_hash">;

export interface BookKpis {
  equity: number;
  today_pnl: number;
  open_positions: number;
  win_rate_30d: number | null;
  profit_factor_30d: number | null;
  closed_30d: number;
  drawdown_percent: number;
}

export interface DashboardState {
  settings: Settings;
  brokers: PublicBroker[];
  bots: Bot[];
  open_trades: Trade[];
  closed_trades: Trade[];
  signals: Signal[];
  logs: EventLog[];
  equity: Record<Book, EquityPoint[]>;
  kpis: Record<Book, BookKpis>;
  meta: {
    generated_at: string;
    user: { id: string; email: string | null; display_name: string | null; role: User["role"]; email_verified: boolean };
  };
}

export function publicBroker(b: BrokerAccount): PublicBroker {
  const rest: Partial<BrokerAccount> = { ...b };
  delete rest.encrypted_token;
  delete rest.bridge_key_hash;
  return rest as PublicBroker;
}

async function kpisFor(userId: string, book: Book, settings: Settings, closed: Trade[], open: Trade[]): Promise<BookKpis> {
  const equity = await bookEquity(userId, book);
  const since = Date.now() - 30 * 86400_000;
  const recent = closed.filter((t) => t.book === book && t.closed_at && Date.parse(t.closed_at) >= since);
  const wins = recent.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -recent.filter((t) => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);
  const state = settings.books[book];
  return {
    equity,
    today_pnl: state.day_start_equity ? equity - state.day_start_equity : 0,
    open_positions: open.filter((t) => t.book === book).length,
    win_rate_30d: recent.length ? (wins.length / recent.length) * 100 : null,
    profit_factor_30d: recent.length ? (grossLoss > 0 ? grossWin / grossLoss : null) : null,
    closed_30d: recent.length,
    drawdown_percent: state.peak_equity > 0 ? Math.max(0, ((state.peak_equity - equity) / state.peak_equity) * 100) : 0,
  };
}

export async function getDashboardState(user: User): Promise<DashboardState> {
  const store = forUser(user.id);
  const settings = await getSettings(user.id);
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();

  // Newest points first, capped: the database returns at most 1,000 rows per query, and asking for
  // 30 days oldest-first used to cut the newest points off (the chart stopped weeks ago).
  const points = (book: Book) =>
    store.equity
      .all({ eq: { book }, since: { field: "created_at", value: since }, order: { field: "created_at", ascending: false }, limit: EQUITY_ROWS })
      .then((rows) => rows.reverse());
  const [brokers, bots, open, closed, signals, logs, realPoints, demoPoints] = await Promise.all([
    store.brokers.all({ order: { field: "created_at" } }),
    store.bots.all({ order: { field: "created_at" } }),
    activeTrades(user.id),
    store.trades.all({ in: { field: "status", values: ["closed", "rejected"] }, order: { field: "closed_at", ascending: false }, limit: 200 }),
    store.signals.all({ order: { field: "received_at", ascending: false }, limit: 50 }),
    store.logs.all({ order: { field: "created_at", ascending: false }, limit: 150 }),
    points("real"),
    points("demo"),
  ]);

  const closedOnly = closed.filter((t) => t.status === "closed");
  const [real, demo] = await Promise.all([
    kpisFor(user.id, "real", settings, closedOnly, open),
    kpisFor(user.id, "demo", settings, closedOnly, open),
  ]);

  return {
    settings: { ...settings, marks: {} },
    brokers: brokers.map(publicBroker),
    bots,
    open_trades: open.sort((a, b) => b.opened_at.localeCompare(a.opened_at)),
    closed_trades: closed,
    signals,
    logs,
    equity: {
      real: thinPoints(realPoints, EQUITY_POINTS),
      demo: thinPoints(demoPoints, EQUITY_POINTS),
    },
    kpis: { real, demo },
    meta: {
      generated_at: new Date().toISOString(),
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        role: user.role,
        email_verified: Boolean(user.email_verified_at),
      },
    },

  };
}

/** Points the Overview equity chart needs; more only makes the dashboard poll heavier. */
export const EQUITY_POINTS = 400;
/** Rows read per book: the database's per-query cap (about 3½ days at one point every 5 minutes). */
const EQUITY_ROWS = 1000;

/**
 * At most `max` points, evenly spread over the series, always keeping the first and the newest
 * (the chart's start and its current value). Order is kept.
 */
export function thinPoints<T>(points: T[], max: number): T[] {
  if (points.length <= max || max < 2) return points;
  const out: T[] = [];
  const step = (points.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * step)]!);
  return out;
}
