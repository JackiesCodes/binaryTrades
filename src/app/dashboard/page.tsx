"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, Plus, ShieldCheck, Wallet } from "lucide-react";

import { useDashboard } from "@/components/app/dashboard-context";
import { CHART_RANGES, EquityChart, inRange, type ChartRange } from "@/components/app/equity-chart";
import { NotifyPrompt } from "@/components/app/notifications-panel";
import { TradeDialog } from "@/components/app/trade-chart";
import { EmptyState, PageSkeleton, Panel } from "@/components/app/widgets";
import { AsideTitle, KV, PositionCard, RangePills, Strip, Switcher, Workspace } from "@/components/app/workspace";
import { api, brokerKindName, money, pct, pnlClass } from "@/lib/client";
import { inScope, totalsByCurrency, tradeStats } from "@/lib/scope";
import type { PublicBroker } from "@/lib/trading/state";
import type { Trade } from "@/lib/trading/types";
import { timeframeLabel } from "@/lib/trading/symbols";
import { cn } from "@/lib/utils";

export default function OverviewPage() {
  const { state, error, view, scope, setAccount, setView } = useDashboard();
  const [range, setRange] = useState<ChartRange>("1M");
  const [list, setList] = useState<"open" | "recent">("open");
  const [botFilter, setBotFilter] = useState<"running" | "paused">("running");
  const [selected, setSelected] = useState<Trade | null>(null);

  const focused = scope?.account ?? null;
  const accountCurve = useAccountCurve(focused?.id ?? null, focused?.balance);
  const curve = useMemo(
    () => (focused ? accountCurve : state ? state.equity[view].map((p) => ({ x: Date.parse(p.created_at), y: p.equity })) : []),
    [state, view, focused, accountCurve],
  );

  if (!state || !scope) {
    return error ? <div className="py-20 text-center text-muted-foreground">{error}</div> : <PageSkeleton />;
  }

  const k = state.kpis[view];
  const settings = state.settings;
  const accounts = scope.accounts;
  const bookAccounts = state.brokers.filter((b) => (b.is_demo ? "demo" : "real") === view);
  const bots = state.bots.filter((b) => b.broker_account_id && scope.ids.has(b.broker_account_id));
  const open = state.open_trades.filter((t) => inScope(scope, t));
  const recent = state.closed_trades.filter((t) => inScope(scope, t) && t.status !== "rejected").slice(0, 6);
  const totals = totalsByCurrency(accounts);
  const main = totals[0] ?? { currency: "USD", balance: 0, equity: 0 };
  const stats = tradeStats(state.closed_trades.filter((t) => inScope(scope, t)));
  const pnlByBot = new Map<string, number>();
  for (const t of [...state.open_trades, ...state.closed_trades]) {
    if (t.bot_id && t.status !== "rejected") pnlByBot.set(t.bot_id, (pnlByBot.get(t.bot_id) ?? 0) + t.pnl);
  }
  const balance = main.balance;
  const inTrades = main.equity - main.balance;
  const attention = accounts.filter((b) => b.status !== "connected");
  const dayLoss = Math.max(0, -k.today_pnl);
  const running = bots.filter((b) => b.status === "running");
  const paused = bots.filter((b) => b.status !== "running");
  const shownBots = botFilter === "running" ? running : paused;
  const botName = selected?.bot_id ? state.bots.find((b) => b.id === selected.bot_id)?.name : undefined;

  if (!state.brokers.length) {
    return (
      <Workspace>
        <GettingStarted />
        <Panel className="border-seal">
          <h2 className="text-base font-semibold text-ivory">Connect your first broker account</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            binaryTrades trades only through accounts you connect: Deriv, any MetaTrader 5 broker (Exness and others), cTrader, OANDA,
            TradeLocker, Binance or Bybit. Start with a demo account to practise with your broker&apos;s demo money. Everything on this
            dashboard comes from those accounts.
          </p>
          <Link
            href="/dashboard/brokers?connect=1"
            className="mt-4 inline-flex h-10 items-center rounded-xl bg-profit px-4 text-sm font-semibold text-ink"
          >
            Connect a broker
          </Link>
        </Panel>
      </Workspace>
    );
  }

  return (
    <Workspace
      strip={
        focused ? (
          <Strip
            icon={Wallet}
            title={focused.label}
            sub={`${brokerKindName(focused.kind)}${focused.login ? ` · ${focused.login}` : ""} · ${focused.is_demo ? "demo" : "real money"} · ${focused.currency}`}
            stats={[
              { label: "Equity", value: money(focused.equity, focused.currency), className: "col-span-2 sm:col-span-1" },
              { label: "Balance", value: money(focused.balance, focused.currency) },
              { label: "In open trades", value: money(focused.equity - focused.balance, focused.currency, true), tone: pnlClass(focused.equity - focused.balance) },
              { label: "Win rate · 30d", value: stats.closed ? `${pct(stats.winRate, 0)} · ${stats.closed}` : "—" },
              { label: "Closed today", value: money(stats.todayClosed, focused.currency, true), tone: pnlClass(stats.todayClosed) },
            ]}
          />
        ) : (
          <Strip
            icon={Wallet}
            title={view === "real" ? "Real accounts" : "Demo accounts"}
            sub={`${accounts.length} account${accounts.length === 1 ? "" : "s"} · ${view === "real" ? "real money" : "your broker's practice money"}${
              totals.length > 1 ? ` · also ${totals.slice(1).map((t) => money(t.equity, t.currency)).join(", ")}` : ""
            }`}
            stats={[
              { label: totals.length > 1 ? `Equity · ${main.currency}` : "Equity", value: money(main.equity, main.currency), className: "col-span-2 sm:col-span-1" },
              { label: "Today", value: money(k.today_pnl, main.currency, true), tone: pnlClass(k.today_pnl) },
              { label: "Win rate · 30d", value: k.closed_30d ? `${pct(k.win_rate_30d, 0)} · ${k.closed_30d}` : "—" },
              {
                label: "Drawdown",
                value: `${k.drawdown_percent.toFixed(1)}% / ${settings.max_drawdown_percent}%`,
                tone: k.drawdown_percent > settings.max_drawdown_percent * 0.6 ? "text-amber-300" : undefined,
              },
              { label: "Open", value: `${k.open_positions} / ${settings.max_open_trades}` },
            ]}
          />
        )
      }
      aside={
        <>
          <AsideTitle>My bots</AsideTitle>
          <Switcher
            value={botFilter}
            onChange={setBotFilter}
            options={[
              { value: "running", label: `Running ${running.length}` },
              { value: "paused", label: `Paused ${paused.length}` },
            ]}
          />
          <div className="rounded-[14px] bg-black/25 px-3">
            {shownBots.length ? (
              shownBots.slice(0, 5).map((bot) => {
                const pnl = pnlByBot.get(bot.id) ?? 0;
                return (
                  <Link
                    key={bot.id}
                    href={`/dashboard/bots/${bot.id}`}
                    className="flex items-center gap-3 border-b border-white/[0.06] py-2.5 last:border-0 hover:opacity-90"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-ivory">{bot.name}</div>
                      <div className="truncate text-xs text-muted-foreground">
                        {bot.symbol} · {timeframeLabel(bot.timeframe)} · {bot.source === "tradingview" ? "TradingView" : bot.strategy?.id === "script" ? "Script" : "Strategy"}
                      </div>
                    </div>
                    <span className={cn("font-mono text-xs tabular-nums", pnlClass(pnl))}>{money(pnl, "USD", true)}</span>
                  </Link>
                );
              })
            ) : (
              <p className="py-4 text-center text-sm text-muted-foreground">No {botFilter} bots on {focused ? "this account" : `${view} accounts`}.</p>
            )}
          </div>
          <Link
            href="/dashboard/bots?new=1"
            className="flex h-12 items-center justify-center gap-2 rounded-xl bg-profit text-[15px] font-bold text-ink hover:bg-profit/90"
          >
            <Plus className="h-4 w-4" /> New bot
          </Link>

          <div className="h-px bg-white/[0.06]" />
          <div className="flex items-center justify-between">
            <AsideTitle icon={ShieldCheck}>Risk Guard · all {view}</AsideTitle>
            <Link href="/dashboard/risk" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-profit max-lg:-my-3 max-lg:min-h-10">
              Edit →
            </Link>
          </div>
          <KV
            rows={[
              ["Daily loss", `${money(dayLoss)} / ${money(settings.daily_loss_limit)}`, dayLoss >= settings.daily_loss_limit * 0.8 ? "text-loss" : undefined],
              ["Drawdown", `${k.drawdown_percent.toFixed(1)}% / ${settings.max_drawdown_percent}%`],
              ["Open trades", `${k.open_positions} / ${settings.max_open_trades}`],
              ["Max trades per bot", String(settings.max_trades_per_bot)],
              ["Kill switch", settings.kill_switch ? "ON" : "Off", settings.kill_switch ? "text-loss" : "text-profit"],
            ]}
          />
          {inTrades > 0.005 && (
            <p className="text-xs text-muted-foreground">
              Equity = balance {money(balance)} + {money(inTrades)} in open trades.
            </p>
          )}
          {attention.length > 0 && (
            <Link href="/dashboard/brokers" className="flex items-start gap-2 rounded-xl bg-amber-400/10 p-3 text-xs text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {attention.length} account{attention.length === 1 ? " needs" : "s need"} attention: {attention.map((a) => a.label).join(", ")}
              </span>
            </Link>
          )}
        </>
      }
    >
      <GettingStarted />
      <NotifyPrompt />

      {focused ? (
        <button type="button" onClick={() => setView(view)} className="inline-flex min-h-10 items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-profit">
          <ArrowLeft className="h-4 w-4" /> All {view} accounts
        </button>
      ) : (
        <AccountCards accounts={bookAccounts} onPick={setAccount} />
      )}

      <Panel>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-ivory">{focused ? "Balance" : "Equity"}</h2>
          <RangePills value={range} options={CHART_RANGES} onChange={setRange} />
        </div>
        <EquityChart points={inRange(curve, range)} currency={focused?.currency ?? main.currency} />
        {focused && <p className="mt-2 text-[11px] text-muted-foreground">From this account&apos;s closed trades over the last 30 days.</p>}
      </Panel>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Switcher
          accent={false}
          value={list}
          onChange={setList}
          className="w-full sm:w-auto"
          options={[
            { value: "open", label: `Open positions ${open.length}` },
            { value: "recent", label: "Recent trades" },
          ]}
        />
        <Link href="/dashboard/trades" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-profit max-lg:-my-3 max-lg:min-h-10">
          All trades →
        </Link>
      </div>
      {(list === "open" ? open : recent).length ? (
        (list === "open" ? open : recent).map((t) => <PositionCard key={t.id} trade={t} onChart={setSelected} />)
      ) : (
        <EmptyState>{list === "open" ? `No open positions on ${focused ? focused.label : `${view} accounts`}.` : "No closed trades yet."}</EmptyState>
      )}
      <TradeDialog trade={selected} botName={botName} onClose={() => setSelected(null)} />
    </Workspace>
  );
}

/** One card per account: tap to see just that account. Scrolls sideways on phones. */
function AccountCards({ accounts, onPick }: { accounts: PublicBroker[]; onPick: (id: string) => void }) {
  const { state } = useDashboard();
  if (!state || accounts.length < 2) return null;
  const openBy = new Map<string, number>();
  for (const t of state.open_trades) if (t.broker_account_id) openBy.set(t.broker_account_id, (openBy.get(t.broker_account_id) ?? 0) + 1);
  return (
    <div className="-mx-3 flex snap-x gap-2 overflow-x-auto px-3 pb-1 no-scrollbar sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0 xl:grid-cols-3">
      {accounts.map((b) => {
        const floating = b.equity - b.balance;
        return (
          <button
            key={b.id}
            type="button"
            onClick={() => onPick(b.id)}
            className="min-w-[230px] snap-start rounded-[16px] bg-panel p-3 text-left transition-colors hover:bg-white/[0.05] sm:min-w-0"
          >
            <div className="flex items-center gap-2">
              <span className={cn("h-2 w-2 shrink-0 rounded-full", b.status === "connected" ? "bg-profit" : "bg-amber-300")} aria-label={b.status} />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ivory">{b.label}</span>
              <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">{brokerKindName(b.kind)}</span>
            </div>
            <div className="mt-2 font-mono text-lg tabular-nums text-ivory">{money(b.equity, b.currency)}</div>
            <div className="mt-0.5 flex gap-3 text-[11px] text-muted-foreground">
              <span className={pnlClass(floating)}>{Math.abs(floating) > 0.005 ? `${money(floating, b.currency, true)} open` : "no open P/L"}</span>
              <span>{openBy.get(b.id) ?? 0} open</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

/** One account's balance curve, fetched when the account is opened and kept for a minute. */
const curveCache = new Map<string, { at: number; points: Array<{ x: number; y: number }> }>();
function useAccountCurve(id: string | null, balance: number | undefined) {
  const [points, setPoints] = useState<Array<{ x: number; y: number }>>([]);
  useEffect(() => {
    if (!id) return setPoints([]);
    const key = `${id}:${balance}`;
    const hit = curveCache.get(key) ?? curveCache.get(id);
    if (hit) setPoints(hit.points);
    if (hit && curveCache.get(key) && Date.now() - hit.at < 60_000) return;
    let alive = true;
    api<{ points: { t: number; balance: number }[] }>(`/api/brokers/${id}/curve`).then(
      (r) => {
        const pts = r.points.map((p) => ({ x: p.t, y: p.balance }));
        curveCache.set(key, { at: Date.now(), points: pts });
        curveCache.set(id, { at: 0, points: pts });
        if (alive) setPoints(pts);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
    // A changed balance (a trade closed) refreshes the curve.
  }, [id, balance]);
  return points;
}

function GettingStarted() {
  const { state } = useDashboard();
  if (!state) return null;
  const user = state.meta.user;
  const hasDemo = state.brokers.some((b) => b.is_demo);
  const steps = [
    { done: user.email_verified, label: "Confirm your email", href: "/dashboard/settings?s=profile", hint: "Needed before connecting a broker." },
    { done: state.brokers.length > 0, label: "Connect a demo account", href: "/dashboard/brokers?connect=1", hint: "Deriv or any MetaTrader 5 broker." },
    {
      done: state.bots.length > 0,
      label: "Test a strategy and create your first bot",
      href: "/dashboard/strategy-lab",
      hint: "Or write your own in Scripts.",
    },
    { done: state.bots.some((b) => b.status === "running"), label: "Start it on your demo account", href: "/dashboard/bots", hint: "Watch it for 2–4 weeks before real money." },
  ];
  const remaining = steps.filter((s) => !s.done).length;
  if (!remaining || (hasDemo && state.bots.some((b) => b.status === "running"))) return null;
  return (
    <Panel title={`Getting started · ${steps.length - remaining} of ${steps.length} done`}>
      <ol className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {steps.map((s, i) => (
          <li key={s.label}>
            <Link
              href={s.href}
              className={cn(
                "flex h-full gap-3 rounded-xl p-3 transition-colors",
                s.done ? "bg-profit/[0.06]" : "bg-black/25 hover:bg-black/40",
              )}
            >
              <span
                className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border font-mono text-xs",
                  s.done ? "border-profit bg-profit text-ink" : "border-white/20 text-muted-foreground",
                )}
              >
                {s.done ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              <span className="min-w-0">
                <span className={cn("block text-sm font-medium", s.done ? "text-muted-foreground line-through" : "text-ivory")}>{s.label}</span>
                <span className="block text-xs text-muted-foreground">{s.hint}</span>
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
