"use client";

import Link from "next/link";
import { InfoTip } from "@/components/app/info-tip";
import { BrokerSymbolInput } from "@/components/app/broker-symbol";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, Octagon, Trash2 } from "lucide-react";

import { MultiplierField, RiskField, WebhookSetup, botKind, botStats, describeCheck, riskBody, riskError, riskLabel, riskValueOf, useBotActions, type RiskValue } from "@/components/app/bot-parts";
import { BotPerformance } from "@/components/app/bot-performance";
import { ChallengePanel } from "@/components/app/challenge";
import { TradingHoursField } from "@/components/app/trading-hours-field";
import { TrailField } from "@/components/app/trail-field";
import { useDashboard, useScopedBrokers } from "@/components/app/dashboard-context";
import { TradeChart, TradeDialog } from "@/components/app/trade-chart";
import { EmptyState, PageSkeleton, Panel, bookClass, selectClass } from "@/components/app/widgets";
import { AsideTitle, FieldBox, KV, PositionCard, RangePills, Strip, Switcher, Workspace } from "@/components/app/workspace";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { brokerKindName, brokerOptionLabel, money, pnlClass, price, SYMBOL_HINTS, timeAgo, usesOwnSymbols } from "@/lib/client";
import { getStrategy } from "@/lib/strategies";
import { DATA_SYMBOLS, timeframeLabel, tradeSizeLabel } from "@/lib/trading/symbols";
import type { TradingHours } from "@/lib/trading/hours";
import type { TrailConfig } from "@/lib/trading/trail";
import type { Bot, Trade } from "@/lib/trading/types";
import { cn } from "@/lib/utils";

type Range = "1D" | "7D" | "1M";
const RANGE_S: Record<Range, number> = { "1D": 86400, "7D": 7 * 86400, "1M": 30 * 86400 };

export default function BotPage() {
  const { id } = useParams<{ id: string }>();
  const { state } = useDashboard();
  if (!state) return <PageSkeleton />;
  const bot = state.bots.find((b) => b.id === id);
  if (!bot) {
    return (
      <EmptyState>
        This bot doesn&apos;t exist any more.{" "}
        <Link href="/dashboard/bots" className="text-profit">
          Back to Bots →
        </Link>
      </EmptyState>
    );
  }
  return <BotView bot={bot} />;
}

function BotView({ bot }: { bot: Bot }) {
  const { state } = useDashboard();
  const router = useRouter();
  const { busy, broker, patch, signal, remove, stop } = useBotActions(bot);
  const [range, setRange] = useState<Range>("7D");
  const [list, setList] = useState<"open" | "closed">("open");
  const challengeOn = Boolean(bot.challenge && !bot.challenge.ended_at);
  const [panel, setPanel] = useState<"settings" | "manual" | "challenge">(challengeOn ? "challenge" : "settings");
  const [risk, setRisk] = useState<RiskValue>(() => riskValueOf(bot));
  const [account, setAccount] = useState(bot.broker_account_id ?? "");
  // Accounts picked in the top bar, plus the one this bot trades on now.
  const pickable = useScopedBrokers(bot.broker_account_id);
  const [hours, setHours] = useState<TradingHours | null>(bot.trading_hours ?? null);
  const [trail, setTrail] = useState<TrailConfig | null>(bot.trail ?? null);
  const [size, setSize] = useState<number>(bot.deriv_multiplier);
  const [symbol, setSymbol] = useState(bot.symbol);
  const [selected, setSelected] = useState<Trade | null>(null);
  const [now] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    setRisk(riskValueOf(bot));
    setAccount(bot.broker_account_id ?? "");
    setHours(bot.trading_hours ?? null);
    setTrail(bot.trail ?? null);
    setSize(bot.deriv_multiplier);
    setSymbol(bot.symbol);
  }, [bot.symbol, bot.risk_percent, bot.risk_amount, bot.broker_account_id, bot.deriv_multiplier, JSON.stringify(bot.trading_hours ?? null), JSON.stringify(bot.trail ?? null)]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!state) return null;
  const s = botStats(bot, state.open_trades, state.closed_trades);
  const kind = botKind(bot);
  const strategy = bot.strategy && bot.strategy.id !== "script" ? getStrategy(bot.strategy.id) : undefined;
  const runningNow = bot.status === "running";
  // Candles: at most ~300 bars of the bot's own timeframe.
  const span = Math.min(RANGE_S[range], bot.timeframe * 300);
  const from = now - span;
  const chartTrades = s.trades.filter((t) => Date.parse(t.opened_at) / 1000 >= from);
  const market = DATA_SYMBOLS.find((d) => d.value === bot.data_symbol)?.label ?? bot.data_symbol;
  const last = s.open[0]?.current_price;
  const savedRisk = riskBody(riskValueOf(bot));
  const nextRisk = riskBody(risk);
  const riskChanged = nextRisk.risk_percent !== savedRisk.risk_percent || nextRisk.risk_amount !== savedRisk.risk_amount;
  const hoursChanged = JSON.stringify(hours) !== JSON.stringify(bot.trading_hours ?? null);
  const trailChanged = JSON.stringify(trail) !== JSON.stringify(bot.trail ?? null);
  const trailInvalid = trail !== null && !(trail.start_r >= 0.1 && trail.start_r <= 20 && trail.distance_r >= 0.1 && trail.distance_r <= 20);
  const sizeChanged = size !== bot.deriv_multiplier;
  const symbolChanged = symbol.trim() !== bot.symbol && symbol.trim().length > 0;
  const dirty = symbolChanged || riskChanged || hoursChanged || trailChanged || sizeChanged || account !== (bot.broker_account_id ?? "");
  const check = describeCheck(bot, timeframeLabel(bot.timeframe));
  const tv = bot.source === "tradingview" || /function\s+onAlert\s*\(/.test(bot.strategy?.code ?? "");
  const list_ = list === "open" ? s.open : s.closed.slice().reverse();

  const save = () =>
    patch(
      {
        ...(riskChanged ? nextRisk : {}),
        ...(account !== (bot.broker_account_id ?? "") ? { broker_account_id: account } : {}),
        ...(hoursChanged ? { trading_hours: hours } : {}),
        ...(trailChanged ? { trail } : {}),
        ...(sizeChanged ? { deriv_multiplier: size } : {}),
        ...(symbolChanged ? { symbol: symbol.trim() } : {}),
      },
      "Settings saved",
    );

  return (
    <Workspace
      strip={
        <Strip
          icon={kind.icon}
          title={bot.name}
          sub={`${kind.label} · ${runningNow ? "Running" : "Paused"}`}
          action={
            <Link href="/dashboard/bots" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-profit max-lg:-my-3 max-lg:min-h-10">
              <ArrowLeft className="h-3.5 w-3.5" /> Bots
            </Link>
          }
          stats={[
            { label: market, value: last ? price(last) : `${bot.symbol} · ${timeframeLabel(bot.timeframe)}` },
            { label: "P&L", value: money(s.pnl, broker?.currency, true), tone: pnlClass(s.pnl) },
            { label: "Win rate", value: s.winRate !== null ? `${s.winRate}% · ${s.closed.length}` : "—" },
            challengeOn
              ? { label: "Risk · challenge", value: `${bot.challenge!.risk_percent}%`, tone: "text-gold" }
              : { label: "Risk", value: riskLabel(bot, broker?.currency) },
            { label: "Last signal", value: bot.last_signal_at ? timeAgo(bot.last_signal_at) : "—" },
          ]}
        />
      }
      aside={
        <>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-black/30 p-1 text-[13px]">
            <span className="truncate rounded-[9px] bg-white/[0.08] px-2 py-2 text-center text-ivory" title={broker?.label}>
              {broker?.label ?? "No account"}
            </span>
            <span className="truncate px-2 py-2 text-center text-muted-foreground">
              {broker?.kind === "deriv" ? tradeSizeLabel(bot.deriv_multiplier) : broker?.kind === "mt5" ? `Magic ${bot.magic}` : broker ? brokerKindName(broker.kind) : "—"}
            </span>
          </div>
          <Switcher
            value={runningNow ? "running" : "paused"}
            onChange={(v) => !busy && v !== bot.status && patch({ status: v }, v === "running" ? "Bot started" : "Bot paused")}
            options={[
              { value: "running", label: "Running" },
              { value: "paused", label: "Paused", tone: "gold" },
            ]}
          />
          {!runningNow && bot.paused_reason && <p className="-mt-1 text-xs text-amber-300">{bot.paused_reason}</p>}
          {(runningNow || s.open.length > 0) && (
            <Button
              variant="outline"
              onClick={() => void stop()}
              disabled={busy}
              className="h-11 w-full border-loss/45 font-bold text-loss hover:bg-loss/10 hover:text-loss"
            >
              <Octagon /> {s.open.length ? `Stop this bot · close ${s.open.length} trade${s.open.length === 1 ? "" : "s"}` : "Stop this bot"}
            </Button>
          )}
          {check && (
            <p
              className={cn(
                "-mt-1 rounded-lg px-3 py-2 text-xs",
                check.tone === "warn" ? "bg-amber-300/10 text-amber-300" : check.tone === "ok" ? "bg-profit/10 text-profit" : "bg-black/25 text-muted-foreground",
              )}
            >
              <span className="font-semibold">Last check{check.at ? ` · ${timeAgo(check.at)}` : ""}:</span> {check.text}
            </p>
          )}
          <Switcher
            accent={false}
            value={panel}
            onChange={setPanel}
            options={[
              { value: "settings", label: "Settings" },
              { value: "manual", label: "Manual" },
              // Challenges are demo-only; the tab doesn't appear for real-money accounts.
              ...(broker?.is_demo || challengeOn ? [{ value: "challenge" as const, label: "Challenge" }] : []),
            ]}
          />

          {panel === "challenge" && broker ? (
            <ChallengePanel bot={bot} broker={broker} />
          ) : panel === "settings" || panel === "challenge" ? (
            <>
              <FieldBox>
                <RiskField value={risk} onChange={setRisk} currency={broker?.currency} />
                <label className="grid gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    Account{s.open.length ? " · close its positions to change" : ""}
                  </span>
                  <select
                    className={cn(selectClass, bookClass(state.brokers.find((b) => b.id === account)?.is_demo))}
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    disabled={s.open.length > 0}
                  >
                    {!bot.broker_account_id && (
                      <option value="" className="text-ivory">
                        Choose account…
                      </option>
                    )}
                    {pickable.map((b) => (
                      <option key={b.id} value={b.id} className={bookClass(b.is_demo)}>
                        {brokerOptionLabel(b)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    {broker && usesOwnSymbols(broker.kind) ? `${brokerKindName(broker.kind)} symbol` : "Market"}
                    {s.open.length ? " · close its trade to change" : ""}
                  </span>
                  {broker && usesOwnSymbols(broker.kind) ? (
                    s.open.length > 0 ? (
                      <Input value={symbol} disabled aria-label="Symbol" />
                    ) : (
                      <BrokerSymbolInput brokerId={broker.id} value={symbol} onChange={(v) => setSymbol(v)} hint={SYMBOL_HINTS[broker.kind]} />
                    )
                  ) : (
                    <select className={selectClass} value={symbol} onChange={(e) => setSymbol(e.target.value)} disabled={s.open.length > 0}>
                      {!DATA_SYMBOLS.some((d) => d.value === symbol) && <option value={symbol}>{symbol}</option>}
                      {DATA_SYMBOLS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                {broker?.kind === "deriv" && <MultiplierField symbol={bot.symbol} value={size} onChange={setSize} />}
                <TradingHoursField value={hours} onChange={setHours} />
                <TrailField value={trail} onChange={setTrail} riskAmount={risk.mode === "amount" ? risk.amount : null} currency={broker?.currency} />
              </FieldBox>
              <KV
                rows={[
                  ["Market", `${bot.symbol} · ${timeframeLabel(bot.timeframe)}`],
                  ["Strategy", strategy?.name ?? kind.label],
                  ...(bot.strategy && bot.strategy.id !== "script"
                    ? Object.entries(bot.strategy.params)
                        .slice(0, 4)
                        .map(([k, v]) => [strategy?.params.find((p) => p.key === k)?.label ?? k, String(v)] as [string, string])
                    : []),
                  ["Price feed", bot.price_source === "broker" ? "MT5 broker" : "Deriv"],
                ]}
              />
              <Button onClick={save} disabled={busy || !dirty || trailInvalid || Boolean(riskError(risk))} className="h-12 w-full text-[15px] font-bold">
                Save settings
              </Button>
              {bot.strategy?.id === "script" && (
                <Button asChild variant="outline" className="w-full">
                  <Link href={`/dashboard/scripts?bot=${bot.id}`}>Edit script</Link>
                </Button>
              )}
            </>
          ) : (
            <>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                Sends an order now on {broker?.label ?? "this bot's account"}
                <InfoTip label="manual orders">It goes through Risk Guard and uses the bot&apos;s risk setting.</InfoTip>
              </p>
              <div className="grid grid-cols-2 gap-2">
                <Button onClick={() => signal("buy")} disabled={busy || !broker} className="h-12 text-[15px] font-bold">
                  Buy
                </Button>
                <Button onClick={() => signal("sell")} disabled={busy || !broker} variant="destructive" className="h-12 text-[15px] font-bold">
                  Sell
                </Button>
              </div>
              <Button onClick={() => signal("close")} disabled={busy || !s.open.length} variant="outline" className="w-full">
                Close position
              </Button>
            </>
          )}

          <div className="h-px bg-white/[0.06]" />
          <AsideTitle>At a glance</AsideTitle>
          <KV
            rows={[
              ["P&L", money(s.pnl, broker?.currency, true), pnlClass(s.pnl)],
              ["Open positions", String(s.open.length)],
              ["Closed trades", String(s.closed.length)],
              ["Win rate", s.winRate !== null ? `${s.winRate}%` : "—"],
              ["Created", new Date(bot.created_at).toLocaleDateString()],
            ]}
          />
          <Button
            variant="ghost"
            className="w-full text-loss hover:bg-loss/10 hover:text-loss"
            disabled={busy}
            onClick={async () => {
              if (await remove()) router.push("/dashboard/bots");
            }}
          >
            <Trash2 /> Delete bot
          </Button>
        </>
      }
    >
      <Panel>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-ivory">
            {market} · {timeframeLabel(bot.timeframe)}
          </h2>
          <RangePills value={range} options={["1D", "7D", "1M"] as Range[]} onChange={setRange} />
        </div>
        <TradeChart key={range} symbol={bot.data_symbol} from={from} to={now} timeframe={bot.timeframe} trades={chartTrades} height={320} />
      </Panel>

      <BotPerformance botId={bot.id} currency={broker?.currency} closedCount={s.closed.length} />

      {tv && (
        <Panel title="TradingView setup">
          <WebhookSetup bot={bot} />
        </Panel>
      )}

      <Switcher
        accent={false}
        value={list}
        onChange={setList}
        className="w-full sm:w-fit"
        options={[
          { value: "open", label: `Open ${s.open.length}` },
          { value: "closed", label: `Closed ${s.closed.length}` },
        ]}
      />
      {list_.length ? (
        list_.slice(0, 20).map((t) => <PositionCard key={t.id} trade={t} onChart={setSelected} />)
      ) : (
        <EmptyState>{list === "open" ? "No open positions." : "No closed trades yet."}</EmptyState>
      )}
      <TradeDialog trade={selected} botName={bot.name} onClose={() => setSelected(null)} />
    </Workspace>
  );
}
