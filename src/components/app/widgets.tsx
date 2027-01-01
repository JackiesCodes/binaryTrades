"use client";

import { useState } from "react";
import { Copy, LineChart } from "lucide-react";

import { useDashboard } from "@/components/app/dashboard-context";
import { useFeedback } from "@/components/app/feedback";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, money, pct, pnlClass, price, timeAgo } from "@/lib/client";
import type { BacktestMetrics } from "@/lib/strategies/backtest";
import type { PublicBroker } from "@/lib/trading/state";
import type { Bot, Trade } from "@/lib/trading/types";
import { cn } from "@/lib/utils";
import { InfoTip } from "@/components/app/info-tip";

export function Panel({
  title,
  info,
  action,
  className,
  children,
}: {
  title?: React.ReactNode;
  /** An explanation of the panel, behind an ⓘ next to its title. */
  info?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("min-w-0 rounded-[18px] bg-panel p-4 sm:p-5", className)}>
      {(title || action) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          {title && (
            <h2 className="flex items-center gap-1 text-sm font-semibold text-ivory">
              {title}
              {info && <InfoTip label={typeof title === "string" ? title : "this section"}>{info}</InfoTip>}
            </h2>
          )}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function PageHeader({ title, description, action }: { title: string; description?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-bold tracking-tight text-ivory sm:text-2xl">{title}</h1>
        {description && <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{description}</p>}
      </div>
      {action}
    </div>
  );
}

export function Kpi({
  label,
  value,
  sub,
  tone,
  className,
}: {
  label: string;
  value: string;
  sub?: React.ReactNode;
  tone?: string;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0 rounded-[18px] bg-panel p-3.5 sm:p-4", className)}>
      <div className="truncate text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 truncate font-mono text-lg font-semibold tabular-nums sm:mt-1.5 sm:text-2xl", tone)}>{value}</div>
      {sub && <div className="mt-0.5 truncate text-[11px] text-muted-foreground sm:mt-1 sm:text-xs">{sub}</div>}
    </div>
  );
}

/** Placeholder blocks shown while the first state load is in flight. */
export function PageSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading">
      <div className="h-8 w-48 animate-pulse rounded-lg bg-white/[0.06]" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {Array.from({ length: 5 }, (_, i) => (
          <div key={i} className={cn("h-24 animate-pulse rounded-2xl bg-white/[0.04]", i === 0 && "col-span-2 lg:col-span-1")} />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-2xl bg-white/[0.04]" />
      <div className="h-48 animate-pulse rounded-2xl bg-white/[0.04]" />
    </div>
  );
}

/** Segmented control (Real / Demo accounts, filters…). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: Array<{ value: T; label: string; activeClass?: string }>;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div role="tablist" className={cn("inline-flex rounded-xl bg-black/30 p-1 text-xs font-semibold sm:text-sm", className)}>
      {options.map((o) => (
        <button
          key={o.value}
          role="tab"
          aria-selected={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "flex-1 whitespace-nowrap rounded-lg px-3 py-1.5 capitalize max-lg:min-h-10 transition-colors sm:px-4",
            value === o.value ? o.activeClass ?? "bg-profit text-ink" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Meter({ label, value, max, display }: { label: string; value: number; max: number; display: string }) {
  const ratio = max > 0 ? Math.min(Math.max(value / max, 0), 1) : 0;
  const color = ratio >= 0.9 ? "bg-loss" : ratio >= 0.6 ? "bg-amber-400" : "bg-profit";
  return (
    <div>
      <div className="flex justify-between gap-3 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="whitespace-nowrap font-mono">{display}</span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
        <div className={cn("h-full rounded-full transition-all", color)} style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}

export function EmptyState({ children }: { children: React.ReactNode }) {
  return <div className="rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-muted-foreground">{children}</div>;
}

/** Simple responsive SVG area chart. */
export function AreaChart({
  points,
  height = 220,
  baseline,
}: {
  points: Array<{ x: number; y: number }>;
  height?: number;
  baseline?: number;
}) {
  if (points.length < 2) {
    return (
      <div className="flex items-center justify-center text-sm text-muted-foreground" style={{ height }}>
        Not enough data yet — the curve fills in as the engine runs.
      </div>
    );
  }
  const W = 800;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  let minY = Math.min(...ys, baseline ?? Infinity);
  let maxY = Math.max(...ys, baseline ?? -Infinity);
  if (minY === maxY) {
    minY -= 1;
    maxY += 1;
  }
  const pad = (maxY - minY) * 0.08;
  minY -= pad;
  maxY += pad;
  const sx = (x: number) => ((x - minX) / (maxX - minX || 1)) * W;
  const sy = (y: number) => height - ((y - minY) / (maxY - minY)) * height;
  const line = points.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(" ");
  const up = points[points.length - 1]!.y >= points[0]!.y;
  const stroke = up ? "rgb(var(--c-profit))" : "rgb(var(--c-loss))";
  const id = up ? "area-up" : "area-down";

  return (
    <svg viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }} role="img" aria-label="Equity curve">
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop style={{ stopColor: stroke }} offset="0" stopOpacity="0.3" />
          <stop style={{ stopColor: stroke }} offset="1" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((f) => (
        <line style={{ stroke: "rgb(var(--c-hi) / 0.06)" }} key={f} x1="0" x2={W} y1={height * f} y2={height * f} />
      ))}
      {baseline !== undefined && (
        <line style={{ stroke: "rgb(var(--c-hi) / 0.2)" }} x1="0" x2={W} y1={sy(baseline)} y2={sy(baseline)} strokeDasharray="4 4" />
      )}
      <path d={`${line} L${W},${height} L0,${height} Z`} fill={`url(#${id})`} />
      <path style={{ stroke }} d={line} fill="none" strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function BotStatusBadge({ bot }: { bot: Bot }) {
  if (bot.status === "running") {
    return (
      <Badge variant="profit">
        <span className="h-1.5 w-1.5 rounded-full bg-current" /> Running
      </Badge>
    );
  }
  return (
    <Badge variant="warning" title={bot.paused_reason ?? undefined}>
      <span className="h-1.5 w-1.5 rounded-full bg-current" /> Paused
    </Badge>
  );
}

/**
 * Real or demo without a REAL / DEMO tag: account names show real money in the site's green and demo in grey,
 * everywhere (top bar, lists, pages). Pair with bookTitle for a hover hint and screen readers.
 */
export function bookClass(isDemo: boolean | null | undefined): string {
  return isDemo ? "text-muted-foreground" : "font-semibold text-profit";
}
export const bookTitle = (isDemo: boolean | null | undefined) => (isDemo ? "Demo account" : "Real-money account");

/** An account's name in its real / demo colour. */
export function AccountName({ broker, className }: { broker: Pick<PublicBroker, "is_demo" | "label"> | null | undefined; className?: string }) {
  if (!broker) return <span className={cn("text-amber-300", className)}>No account</span>;
  return (
    <span className={cn(bookClass(broker.is_demo), className)} title={bookTitle(broker.is_demo)}>
      {broker.label}
      <span className="sr-only"> ({broker.is_demo ? "demo" : "real money"})</span>
    </span>
  );
}

export function BrokerStatusBadge({ broker }: { broker: PublicBroker }) {
  if (broker.status === "connected") return <Badge variant="profit">● Connected</Badge>;
  if (broker.status === "waiting") return <Badge variant="warning">● {broker.kind === "mt5" ? "Waiting for bridge" : "Starting up"}</Badge>;
  return <Badge variant="loss">● Error</Badge>;
}

export function PositionsTable({
  trades,
  showBook = false,
  onSelect,
}: {
  trades: Trade[];
  showBook?: boolean;
  /** Called with a trade when its chart button is pressed. */
  onSelect?: (trade: Trade) => void;
}) {
  const { state, refresh } = useDashboard();
  const { confirm, toast } = useFeedback();
  const [closing, setClosing] = useState<string | null>(null);
  const bots = new Map(state?.bots.map((b) => [b.id, b]));
  const brokers = new Map(state?.brokers.map((b) => [b.id, b]));

  const close = async (trade: Trade) => {
    const ok = await confirm({
      title: `Close ${trade.side.toUpperCase()} ${trade.symbol}?`,
      description:
        trade.book === "real"
          ? "This closes a real-money position at the current market price."
          : "Closes this demo-account position at the current market price.",
      confirmLabel: "Close position",
      danger: trade.book === "real",
    });
    if (!ok) return;
    setClosing(trade.id);
    try {
      await api(`/api/trades/${trade.id}/close`, "POST");
      await refresh();
      toast(`${trade.symbol} close sent`, "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setClosing(null);
    }
  };

  if (!trades.length) return <EmptyState>No open positions.</EmptyState>;

  const size = (t: Trade) =>
    t.status === "pending" ? (
      <span className="text-amber-300">pending</span>
    ) : t.size_unit === "stake" ? (
      money(t.size)
    ) : t.size_unit === "lots" ? (
      `${t.size} lots`
    ) : (
      `${t.size.toFixed(2)} u`
    );
  const botLabel = (t: Trade) =>
    (t.bot_id && bots.get(t.bot_id)?.name) || (t.external ? `Other EA / manual${t.magic ? ` #${t.magic}` : ""}` : "—");
  const account = (t: Trade) => (t.broker_account_id && brokers.get(t.broker_account_id)?.label) || "—";
  const currency = (t: Trade) => (t.broker_account_id && brokers.get(t.broker_account_id)?.currency) || "USD";

  return (
    <>
      {/* Phones: one card per position */}
      <ul className="space-y-2 md:hidden">
        {trades.map((t) => (
          <li key={t.id} className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold">{t.symbol}</span>
                  <span
                    className={cn(
                      "rounded-md px-1.5 py-0.5 text-[10px] font-bold",
                      t.side === "buy" ? "bg-profit/15 text-profit" : "bg-loss/15 text-loss",
                    )}
                  >
                    {t.side.toUpperCase()}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-xs text-muted-foreground">
                  {botLabel(t)} · <span className={cn(showBook && bookClass(t.book === "demo"))} title={showBook ? bookTitle(t.book === "demo") : undefined}>{account(t)}</span>
                </div>
              </div>
              <div className={cn("text-right font-mono text-base font-semibold tabular-nums", pnlClass(t.pnl))}>
                {money(t.pnl, currency(t), true)}
              </div>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
              <div>
                <div className="font-sans text-[10px] uppercase tracking-wider">Size</div>
                <div className="text-foreground">{size(t)}</div>
              </div>
              <div>
                <div className="font-sans text-[10px] uppercase tracking-wider">Entry</div>
                <div className="text-foreground">{price(t.entry_price)}</div>
              </div>
              <div>
                <div className="font-sans text-[10px] uppercase tracking-wider">SL / TP</div>
                <div>
                  {price(t.sl)} / {price(t.tp)}
                </div>
              </div>
            </div>
            <div className={cn("mt-3 grid gap-2", onSelect ? "grid-cols-2" : "grid-cols-1")}>
              {onSelect && (
                <Button variant="ghost" size="sm" onClick={() => onSelect(t)}>
                  <LineChart /> Chart
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => close(t)} disabled={closing === t.id || Boolean(t.close_reason)}>
                {t.close_reason ? "Closing…" : "Close position"}
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {/* Tablets and up: table */}
      <div className="scrollbar-thin -mx-1 hidden overflow-x-auto md:block">
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="text-left text-xs text-muted-foreground">
            <th className="px-2 py-2 font-medium">Symbol</th>
            <th className="px-2 py-2 font-medium">Side</th>
            <th className="px-2 py-2 font-medium">Size</th>
            <th className="px-2 py-2 font-medium">Entry</th>
            <th className="px-2 py-2 font-medium">SL / TP</th>
            <th className="px-2 py-2 font-medium">Bot</th>
            <th className="px-2 py-2 font-medium">Account</th>
            <th className="px-2 py-2 text-right font-medium">P&amp;L</th>
            <th className="px-2 py-2" />
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => {
            const bot = t.bot_id ? bots.get(t.bot_id) : undefined;
            const broker = t.broker_account_id ? brokers.get(t.broker_account_id) : undefined;
            return (
              <tr key={t.id} className="border-t border-white/5">
                <td className="px-2 py-2.5 font-semibold">{t.symbol}</td>
                <td className={cn("px-2 py-2.5 font-medium", t.side === "buy" ? "text-profit" : "text-loss")}>
                  {t.side.toUpperCase()}
                </td>
                <td className="px-2 py-2.5 font-mono tabular-nums">{size(t)}</td>
                <td className="px-2 py-2.5 font-mono">{price(t.entry_price)}</td>
                <td className="px-2 py-2.5 font-mono text-muted-foreground">
                  {price(t.sl)} / {price(t.tp)}
                </td>
                <td className="px-2 py-2.5">{bot?.name ?? (t.external ? <span className="text-muted-foreground">Other EA / manual{t.magic ? ` #${t.magic}` : ""}</span> : "—")}</td>
                <td className={cn("px-2 py-2.5 text-muted-foreground", showBook && bookClass(t.book === "demo"))} title={showBook ? bookTitle(t.book === "demo") : undefined}>
                  {broker?.label ?? "—"}
                </td>
                <td className={cn("px-2 py-2.5 text-right font-mono", pnlClass(t.pnl))}>{money(t.pnl, broker?.currency, true)}</td>
                <td className="whitespace-nowrap px-2 py-2.5 text-right">
                  {onSelect && (
                    <Button variant="ghost" size="sm" onClick={() => onSelect(t)} aria-label="Chart">
                      <LineChart />
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => close(t)} disabled={closing === t.id || Boolean(t.close_reason)}>
                    {t.close_reason ? "Closing…" : "Close"}
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    </>
  );
}

export function Field({
  label,
  hint,
  note,
  children,
  className,
}: {
  label: string;
  /** An explanation, behind an ⓘ next to the label. */
  hint?: React.ReactNode;
  /** Always on show under the field: safety notes, warnings, errors, status, links. */
  note?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("block space-y-1.5", className)}>
      <span className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
        {label}
        {hint && <InfoTip label={label}>{hint}</InfoTip>}
      </span>
      {children}
      {note && <span className="block text-xs text-muted-foreground">{note}</span>}
    </label>
  );
}

export const selectClass =
  "h-11 w-full rounded-xl border border-white/10 bg-black/25 px-3 text-base text-foreground sm:text-sm focus:border-profit/50 focus:outline-none [&>option]:bg-ink [&>optgroup]:bg-ink";

export function LastSeen({ iso }: { iso: string | null }) {
  return <span className="text-xs text-muted-foreground">{timeAgo(iso)}</span>;
}

export function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 text-xs text-muted-foreground">{label}</div>
      <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 break-all rounded-lg bg-black/40 px-3 py-2 font-mono text-xs">{value}</code>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={async () => {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          <Copy /> {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

export function MetricsGrid({ m }: { m: BacktestMetrics }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <Kpi
        label="Return"
        value={pct(m.return_percent, 1, true)}
        tone={pnlClass(m.return_percent)}
        sub={`Buy & hold ${pct(m.buy_hold_percent, 1, true)}`}
      />
      <Kpi label="Max drawdown" value={pct(-m.max_drawdown_percent)} />
      <Kpi label="Win rate" value={pct(m.win_rate, 0)} sub={`${m.trades} trades · avg ${m.avg_r.toFixed(2)}R`} />
      <Kpi
        label="Profit factor"
        value={m.profit_factor === null ? "∞" : m.profit_factor.toFixed(2)}
        sub={`Sharpe ${m.sharpe.toFixed(2)}`}
      />
    </div>
  );
}
