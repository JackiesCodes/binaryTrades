"use client";

import Link from "next/link";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { BookOpen, ClipboardPaste, Code2, FileUp, FlaskConical, Rocket, Save, Trash2, TriangleAlert, Webhook } from "lucide-react";

import { useDashboard, useScopedBrokers } from "@/components/app/dashboard-context";
import { useFeedback } from "@/components/app/feedback";
import { EquityChart } from "@/components/app/equity-chart";
import { TrailField } from "@/components/app/trail-field";
import { tidyCode } from "@/lib/strategies/tidy-code";
import { MultiplierField, RiskField, riskBody, riskError, riskValueOf, useBotActions, type RiskValue } from "@/components/app/bot-parts";
import { AccountName, EmptyState, Field, MetricsGrid, PageSkeleton, Panel, selectClass } from "@/components/app/widgets";
import { AsideTitle, FieldBox, KV, Strip, Switcher, Workspace } from "@/components/app/workspace";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, brokerKindName, brokerOptionLabel, brokerSymbolFor, money, pct, pnlClass, price, SYMBOL_HINTS, usesOwnSymbols } from "@/lib/client";
import type { BacktestResult } from "@/lib/strategies/backtest";
import { SCRIPT_REFERENCE, SCRIPT_TEMPLATES, looksLikePine } from "@/lib/strategies/script-templates";
import { AUTO_MULTIPLIER, DATA_SYMBOLS, TIMEFRAMES, timeframeLabel } from "@/lib/trading/symbols";
import { genericSymbol } from "@/lib/trading/symbol-match";
import { InfoTip } from "@/components/app/info-tip";
import { AccountSelect, BrokerSymbolInput, MarketSelect, carryMarket, useMarkets } from "@/components/app/broker-symbol";
import type { PublicBroker } from "@/lib/trading/state";
import { sanitizeTrail, type TrailConfig } from "@/lib/trading/trail";
import { DEFAULT_TRAIL } from "@/lib/prefs";
import type { Bot } from "@/lib/trading/types";
import { cn } from "@/lib/utils";

interface CheckResult {
  inputs: Record<string, number>;
  logs: string[];
  has_on_alert?: boolean;
  has_on_bar?: boolean;
}
type TestResult = CheckResult & BacktestResult & { range: { from: number; to: number; bars: number }; prices?: { source: "broker" | "deriv"; symbol: string; note: string | null } };

const RISK_KEYS = new Set(["atr_mult", "rr"]);

export default function ScriptsPage() {
  return (
    <Suspense>
      <ScriptStudio />
    </Suspense>
  );
}

function ScriptStudio() {
  const { state, refresh, prefs, scope } = useDashboard();
  const { toast } = useFeedback();
  const search = useSearchParams();
  const editingId = search.get("bot");
  const editing = state?.bots.find((b) => b.id === editingId && b.strategy?.id === "script");
  // Script bots on the account(s) picked in the top bar; bots without an account always show.
  const scriptBots = state?.bots.filter((b) => b.strategy?.id === "script" && (!b.broker_account_id || !scope || scope.ids.has(b.broker_account_id))) ?? [];

  const [code, setCode] = useState(SCRIPT_TEMPLATES[0]!.code);
  const [inputs, setInputs] = useState<Record<string, number>>({});
  const [values, setValues] = useState<Record<string, number>>({});
  const [atrMult, setAtrMult] = useState(2);
  const [rr, setRr] = useState(2);
  // Shared by Test and Create bot, so a test risks what the bot will (e.g. Fixed $20 per trade).
  const [risk, setRisk] = useState<RiskValue>(riskValueOf(prefs.bot_defaults));
  // Protect profits, also shared: the test trails winners exactly as the bot will.
  const [trail, setTrail] = useState<TrailConfig | null>(prefs.bot_defaults.trail ? { ...DEFAULT_TRAIL } : null);
  // The account whose markets and prices the page uses (the top bar's account, or the one chosen here).
  const [brokerId, setBrokerId] = useState("");
  const broker = state?.brokers.find((b) => b.id === brokerId);
  const markets = useMarkets(broker);
  // A Deriv code (R_75) for Deriv's list, or the account's own symbol (XAUUSDm) for a broker's list.
  const [market, setMarket] = useState("R_75");
  const option = markets.options.find((o) => o.value === market);
  const dataSymbol = markets.fromBroker ? option?.data ?? null : market;
  const lastOption = useRef(option);
  const [timeframe, setTimeframe] = useState(prefs.bot_defaults.timeframe);
  const [busy, setBusy] = useState<"check" | "test" | "deploy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const loadedFor = useRef<string | null>(null);
  const [tab, setTab] = useState<"test" | "deploy">("test");

  // Follow the account chosen in the top bar; with a whole group chosen, its first account.
  const scopeAccount = scope?.account?.id ?? scope?.accounts[0]?.id ?? "";
  // The accounts offered: those picked in the top bar, plus the one a script bot being edited trades on.
  const pickable = useScopedBrokers(editingId ? brokerId : null);
  useEffect(() => {
    if (!editingId && scopeAccount) setBrokerId(scopeAccount);
  }, [scopeAccount, editingId]);

  // A new list (another account): keep the same market under the new account's name (EURUSD → EURUSDm).
  useEffect(() => {
    if (markets.loading) return;
    setMarket((m) => carryMarket(m, lastOption.current, markets.options));
  }, [markets.options, markets.loading]);
  useEffect(() => {
    if (option) lastOption.current = option;
  }, [option]);

  // Load the bot being edited once its data arrives.
  useEffect(() => {
    if (!editing || loadedFor.current === editing.id) return;
    loadedFor.current = editing.id;
    const params = editing.strategy?.params ?? {};
    setCode(editing.strategy?.code ?? "");
    setInputs(Object.fromEntries(Object.entries(params).filter(([k]) => !RISK_KEYS.has(k))));
    setValues(Object.fromEntries(Object.entries(params).filter(([k]) => !RISK_KEYS.has(k))));
    setAtrMult(params.atr_mult ?? 2);
    setRr(params.rr ?? 2);
    if (editing.broker_account_id) setBrokerId(editing.broker_account_id);
    const onBroker = state?.brokers.find((b) => b.id === editing.broker_account_id);
    setMarket(onBroker && onBroker.kind !== "deriv" ? editing.symbol : editing.data_symbol);
    setRisk(riskValueOf(editing));
    setTrail(editing.trail ?? null);
    setTimeframe(editing.timeframe);
    setCheck(null);
    setTest(null);
    setError(null);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  /** What the test routes need to load this market's prices: the broker's own, or Deriv's. */
  const marketBody = markets.fromBroker ? { broker_account_id: brokerId, symbol: market, data_symbol: dataSymbol ?? undefined } : { data_symbol: market };

  const isPine = useMemo(() => looksLikePine(code), [code]);
  const params = { ...values, atr_mult: atrMult, rr };

  const applyInputs = (found: Record<string, number>) => {
    setInputs(found);
    // Keep values the user already typed for inputs that still exist.
    setValues((prev) => Object.fromEntries(Object.entries(found).map(([k, v]) => [k, k in prev ? prev[k]! : v])));
  };

  const run = async (kind: "check" | "test") => {
    setBusy(kind);
    setError(null);
    try {
      const body = { code, params, ...(kind === "test" ? { ...marketBody, timeframe, ...riskBody(risk), trail } : {}) };
      const res = await api<CheckResult | TestResult>("/api/scripts/test", "POST", body);
      applyInputs(res.inputs);
      setCheck(res);
      setTest(kind === "test" ? (res as TestResult) : null);
      if (kind === "check") toast("Script looks good", "success");
    } catch (e) {
      setError((e as Error).message);
      setTest(null);
    } finally {
      setBusy(null);
    }
  };

  const saveEdits = async () => {
    if (!editing) return;
    setBusy("deploy");
    setError(null);
    try {
      await api(`/api/bots/${editing.id}`, "PATCH", {
        script: code,
        strategy_params: params,
        ...(JSON.stringify(trail) !== JSON.stringify(editing.trail ?? null) ? { trail } : {}),
      });
      await refresh();
      toast(`${editing.name} updated — the new script runs from the next candle`, "success");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const loadTemplate = (id: string) => {
    const t = SCRIPT_TEMPLATES.find((x) => x.id === id);
    if (!t) return;
    setCode(t.code);
    setCheck(null);
    setTest(null);
    setError(null);
  };

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        setCode(text);
        setCheck(null);
        setTest(null);
        setError(null);
      } else toast("The clipboard is empty", "error");
    } catch {
      toast("Your browser blocked clipboard access — long-press in the editor and choose Paste instead.", "error");
    }
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 50_000) return toast("That file is too large for a script (max 50 KB).", "error");
    setCode(await file.text());
    setCheck(null);
    setTest(null);
    setError(null);
  };

  if (!state) return <PageSkeleton />;

  const disabled = busy !== null || isPine || !code.trim();
  const template = SCRIPT_TEMPLATES.find((t) => t.code === code);
  const marketLabel = option?.label ?? market;
  const marketHint = markets.fromBroker
    ? `${broker?.label}'s own markets and prices`
    : markets.loading
      ? "Loading this account's markets…"
      : broker && broker.kind !== "deriv"
        ? markets.error
          ? `Couldn't load ${broker.label}'s markets (${markets.error}), so this shows Deriv's`
          : `${broker.label} can't list its markets here, so tests use Deriv's prices`
        : "Deriv's markets and prices";
  // Loading, or an account that can't list its markets: on show. Otherwise behind the ⓘ.
  const marketWarn = !markets.fromBroker && (markets.loading || Boolean(broker && broker.kind !== "deriv"));
  const marketProps = marketWarn ? { note: marketHint } : { hint: marketHint };

  return (
    <Workspace
      strip={
        <Strip
          icon={Code2}
          title={editing ? `Edit · ${editing.name}` : "Scripts"}
          sub={editing ? "Saving updates the running bot from its next candle" : "Your own JavaScript strategies"}
          action={
            editing ? (
              <Link href="/dashboard/scripts" className="text-xs text-muted-foreground hover:text-profit">
                New script
              </Link>
            ) : undefined
          }
          stats={[
            { label: "Market", value: marketLabel },
            { label: "Timeframe", value: timeframeLabel(timeframe) },
            {
              label: "Last test",
              value: test ? pct(test.metrics.return_percent, 1, true) : "—",
              tone: test ? pnlClass(test.metrics.return_percent) : undefined,
            },
            { label: "Trades", value: test ? String(test.metrics.trades) : "—" },
            { label: "Script bots", value: String(scriptBots.length) },
          ]}
        />
      }
      aside={
        <>
          <Switcher
            value={tab}
            onChange={setTab}
            options={[
              { value: "test", label: "Test" },
              { value: "deploy", label: editing ? "Save" : "Create bot" },
            ]}
          />
          {tab === "test" ? (
            <>
              <FieldBox>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Account" className="col-span-2">
                    <AccountSelect brokers={pickable} value={brokerId} onChange={setBrokerId} />
                  </Field>
                  <Field label="Market" className="col-span-2" {...marketProps}>
                    <MarketSelect className={selectClass} value={market} options={markets.options} onChange={setMarket} />
                  </Field>
                  <Field label="Timeframe">
                    <select className={selectClass} value={timeframe} onChange={(e) => setTimeframe(Number(e.target.value))}>
                      {TIMEFRAMES.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Stop (× ATR)" hint="Only if the script sets no stop">
                    <Input type="number" step="0.1" min="0.1" value={atrMult} onChange={(e) => setAtrMult(Number(e.target.value))} />
                  </Field>
                  <Field label="Reward : risk" hint="Only if the script sets no target · 0 = exit on signal">
                    <Input type="number" step="0.5" min="0" value={rr} onChange={(e) => setRr(Number(e.target.value))} />
                  </Field>
                  <div className="col-span-2">
                    <RiskField value={risk} onChange={setRisk} />
                  </div>
                  <div className="col-span-2">
                    <TrailField value={trail} onChange={setTrail} riskAmount={risk.mode === "amount" ? risk.amount : null} />
                  </div>
                  {Object.keys(inputs).map((k) => (
                    <Field key={k} label={k}>
                      <Input type="number" step="any" value={values[k] ?? inputs[k]} onChange={(e) => setValues({ ...values, [k]: Number(e.target.value) })} />
                    </Field>
                  ))}
                </div>
              </FieldBox>
              <div className="grid grid-cols-[auto_1fr] gap-2">
                <Button variant="outline" onClick={() => run("check")} disabled={disabled} className="h-12">
                  {busy === "check" ? "Checking…" : "Check"}
                </Button>
                <Button onClick={() => run("test")} disabled={disabled} className="h-12 text-[15px] font-bold">
                  <FlaskConical /> {busy === "test" ? "Testing on history…" : "Test on history"}
                </Button>
              </div>
            </>
          ) : editing ? (
            <>
              <p className="text-sm text-muted-foreground">
                Saves the code and its settings to <b className="text-ivory">{editing.name}</b>. The bot keeps running and uses the new script from the next
                candle.
              </p>
              <KV
                rows={[
                  ["Market", `${editing.symbol} · ${timeframeLabel(editing.timeframe)}`],
                  ["Status", editing.status === "running" ? "Running" : "Paused", editing.status === "running" ? "text-profit" : "text-gold"],
                  ["Stop / target", `${atrMult} × ATR · ${rr} : 1`],
                ]}
              />
              <Button onClick={saveEdits} disabled={disabled} className="h-12 w-full text-[15px] font-bold">
                <Save /> {busy === "deploy" ? "Saving…" : "Save changes"}
              </Button>
              <Button asChild variant="outline" className="w-full">
                <Link href={`/dashboard/bots/${editing.id}`}>Open bot</Link>
              </Button>
            </>
          ) : (
            <DeployPanel
              brokers={pickable}
              code={code}
              params={params}
              brokerId={brokerId}
              onBrokerId={setBrokerId}
              market={market}
              onMarket={setMarket}
              markets={markets}
              dataSymbol={dataSymbol}
              marketProps={marketProps}
              timeframe={timeframe}
              onTimeframe={setTimeframe}
              risk={risk}
              onRisk={setRisk}
              trail={trail}
              onTrail={setTrail}
              disabled={disabled}
              onError={setError}
              onBusy={(b) => setBusy(b ? "deploy" : null)}
              busy={busy === "deploy"}
            />
          )}

          <div className="h-px bg-white/[0.06]" />
          <AsideTitle>Your script bots</AsideTitle>
          {scriptBots.length ? (
            <div className="rounded-[14px] bg-black/25 px-3">
              {scriptBots.map((b) => (
                <ScriptBotRow key={b.id} bot={b} broker={state.brokers.find((x) => x.id === b.broker_account_id)} active={b.id === editingId} />
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No script bots yet.</p>
          )}
          <div className="h-px bg-white/[0.06]" />
          <Reference />
        </>
      }
    >
      <Panel>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="mr-auto flex items-center gap-2 text-sm font-semibold text-ivory">
            <Code2 className="h-4 w-4" /> Script
          </h2>
          {!editing && (
            <select
              aria-label="Start from a template"
              className={cn(selectClass, "h-9 w-auto max-w-full text-sm")}
              value={template?.id ?? ""}
              onChange={(e) => loadTemplate(e.target.value)}
            >
              <option value="" disabled>
                Start from a template…
              </option>
              {SCRIPT_TEMPLATES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
          <Button size="sm" variant="ghost" onClick={paste} aria-label="Paste from clipboard">
            <ClipboardPaste /> <span className="hidden sm:inline">Paste</span>
          </Button>
          <Button size="sm" variant="ghost" asChild>
            <label className="cursor-pointer" aria-label="Open a file">
              <FileUp /> <span className="hidden sm:inline">Open file</span>
              <input type="file" accept=".js,.txt,.mjs,text/plain,text/javascript" className="sr-only" onChange={(e) => loadFile(e.target.files?.[0])} />
            </label>
          </Button>
        </div>
        {template && !editing && <p className="mb-3 text-xs text-muted-foreground">{template.description}</p>}
        <CodeEditor value={code} onChange={setCode} errorLine={lineOf(error)} />
        {isPine && (
          <div className="mt-3 flex gap-2 rounded-xl bg-amber-400/[0.07] p-3 text-xs leading-relaxed text-amber-200">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              This looks like TradingView <b>Pine Script</b>. Pine only runs inside TradingView. To trade it from here, create a{" "}
              <Link href="/dashboard/bots?new=1&tv=1" className="underline">
                TradingView alerts bot
              </Link>{" "}
              and point your alert at it, or rewrite the logic in JavaScript (start from a template).
            </span>
          </div>
        )}
        {error && (
          <pre role="alert" className="mt-3 whitespace-pre-wrap rounded-xl bg-loss/10 px-3 py-2 font-mono text-xs text-loss">
            {error}
          </pre>
        )}
      </Panel>

      {check && <ScriptOutput check={check} test={test} label={marketLabel} timeframe={timeframe} />}
      {/function\s+onAlert\s*\(/.test(code) && <AlertTester code={code} params={params} market={marketBody} timeframe={timeframe} />}
    </Workspace>
  );
}

function lineOf(error: string | null): number | null {
  const m = error?.match(/^Line (\d+):/);
  return m ? Number(m[1]) : null;
}

function CodeEditor({ value, onChange, errorLine }: { value: string; onChange: (v: string) => void; errorLine: number | null }) {
  const gutter = useRef<HTMLDivElement>(null);
  // A final newline doesn't start a line of its own.
  const lines = Math.max(1, value.split("\n").length - (value.endsWith("\n") ? 1 : 0));

  // Code copied from a chat, a document or a web page often brings blank lines at the end and
  // invisible characters (non-breaking or zero-width spaces) that break the script. Paste clean text.
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const raw = e.clipboardData.getData("text/plain");
    if (!raw) return;
    e.preventDefault();
    const el = e.currentTarget;
    const { selectionStart: start, selectionEnd: end } = el;
    const clean = tidyCode(raw);
    const atEnd = !value.slice(end).trim();
    const next = atEnd ? tidyCode(value.slice(0, start) + clean) : value.slice(0, start) + clean + value.slice(end);
    onChange(next);
    const caret = Math.min(start + clean.length, next.length);
    requestAnimationFrame(() => el.setSelectionRange(caret, caret));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab" || e.shiftKey) return;
    e.preventDefault();
    const el = e.currentTarget;
    const { selectionStart: start, selectionEnd: end } = el;
    const next = `${value.slice(0, start)}  ${value.slice(end)}`;
    onChange(next);
    requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
  };

  return (
    <div className="flex overflow-hidden rounded-xl border border-white/10 bg-black/30 focus-within:border-profit/40">
      {/* The line numbers sit in a box exactly as tall as the editor (they used to be as tall as the
          whole script, so a long script showed numbers running on below the editor).
          Phones: long lines wrap instead of scrolling sideways, so the numbers (which can't follow
          wrapped lines) are left out there. */}
      <div aria-hidden className="relative hidden shrink-0 border-r border-white/5 sm:block" style={{ width: `calc(${String(lines).length}ch + 1.25rem)` }}>
        <div
          ref={gutter}
          className="absolute inset-0 select-none overflow-hidden py-3 pl-2 pr-2 text-right font-mono text-xs leading-5 text-muted-foreground/60"
        >
          {Array.from({ length: lines }, (_, i) => (
            <div key={i} className={cn(errorLine === i + 1 && "rounded bg-loss/30 text-loss")}>
              {i + 1}
            </div>
          ))}
          {/* Room to scroll the last number level with the last line, past the editor's scrollbar. */}
          <div className="h-6" />
        </div>
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => {
          const tidy = tidyCode(value);
          if (tidy !== value) onChange(tidy);
        }}
        onScroll={(e) => gutter.current && (gutter.current.scrollTop = e.currentTarget.scrollTop)}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-label="Strategy script"
        className="scrollbar-thin h-[22rem] min-w-0 flex-1 resize-y whitespace-pre-wrap bg-transparent p-3 font-mono text-base leading-5 [overflow-wrap:anywhere] sm:whitespace-pre sm:[overflow-wrap:normal] text-foreground outline-none sm:h-[26rem] sm:text-xs sm:leading-5"
      />
    </div>
  );
}

function ScriptOutput({ check, test, label, timeframe }: { check: CheckResult; test: TestResult | null; label: string; timeframe: number }) {
  return (
    <Panel title={test ? `Test results · ${label} ${timeframeLabel(timeframe)}` : "Check results"}>
      {test ? (
        <div className="space-y-4">
          <div className="text-xs text-muted-foreground">
            {new Date(test.range.from * 1000).toLocaleDateString()} → {new Date(test.range.to * 1000).toLocaleDateString()} · {test.range.bars} candles ·
            $10,000 start · costs included
            {test.prices && ` · ${test.prices.source === "broker" ? `${test.prices.symbol} prices from your broker` : `Deriv's ${test.prices.symbol} prices`}`}
          </div>
          {test.prices?.note && <p className="text-xs text-amber-300">{test.prices.note}</p>}
          <EquityChart points={test.equity.map((p) => ({ x: p.epoch * 1000, y: p.equity }))} height={240} />
          <MetricsGrid m={test.metrics} />
          {test.trades.length ? (
            <div className="scrollbar-thin max-h-64 overflow-auto">
              <table className="w-full min-w-[480px] text-xs">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="px-2 py-1.5 font-medium">Opened</th>
                    <th className="px-2 py-1.5 font-medium">Side</th>
                    <th className="px-2 py-1.5 font-medium">Entry → Exit</th>
                    <th className="px-2 py-1.5 font-medium">Exit</th>
                    <th className="px-2 py-1.5 text-right font-medium">P&amp;L</th>
                  </tr>
                </thead>
                <tbody>
                  {[...test.trades].reverse().map((t, i) => (
                    <tr key={i} className="border-t border-white/5">
                      <td className="px-2 py-1.5">{new Date(t.entry_epoch * 1000).toLocaleString()}</td>
                      <td className={cn("px-2 py-1.5", t.side === "buy" ? "text-profit" : "text-loss")}>{t.side.toUpperCase()}</td>
                      <td className="px-2 py-1.5 font-mono">
                        {price(t.entry)} → {price(t.exit)}
                      </td>
                      <td className="px-2 py-1.5 text-muted-foreground">{t.reason}</td>
                      <td className={cn("px-2 py-1.5 text-right font-mono", pnlClass(t.pnl))}>{money(t.pnl, "USD", true)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState>The script made no trades in this period.</EmptyState>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            A good backtest is not a promise. Results can fade live, so run a new script on a demo account before giving it real money.
          </p>
        </div>
      ) : (
        <p className="text-sm text-profit">The script runs without errors.</p>
      )}
      {check.logs.length > 0 && (
        <div className="mt-4">
          <div className="mb-1 text-xs text-muted-foreground">Output</div>
          <pre className="scrollbar-thin max-h-40 overflow-auto rounded-xl bg-black/30 p-3 font-mono text-xs text-muted-foreground">{check.logs.join("\n")}</pre>
        </div>
      )}
    </Panel>
  );
}

function DeployPanel({
  brokers,
  code,
  params,
  brokerId,
  onBrokerId,
  market,
  onMarket,
  markets,
  dataSymbol,
  marketProps,
  timeframe,
  onTimeframe,
  risk,
  onRisk,
  trail,
  onTrail,
  disabled,
  busy,
  onBusy,
  onError,
}: {
  brokers: PublicBroker[];
  code: string;
  params: Record<string, number>;
  brokerId: string;
  onBrokerId: (id: string) => void;
  market: string;
  onMarket: (v: string) => void;
  markets: ReturnType<typeof useMarkets>;
  /** The Deriv market with the same prices, or null when Deriv doesn't have it. */
  dataSymbol: string | null;
  marketProps: { hint?: string; note?: string };
  timeframe: number;
  onTimeframe: (v: number) => void;
  risk: RiskValue;
  onRisk: (r: RiskValue) => void;
  trail: TrailConfig | null;
  onTrail: (t: TrailConfig | null) => void;
  disabled: boolean;
  busy: boolean;
  onBusy: (b: boolean) => void;
  onError: (e: string | null) => void;
}) {
  const { state, refresh, prefs } = useDashboard();
  const { confirm, toast } = useFeedback();
  const router = useRouter();
  const [name, setName] = useState("");
  const broker = brokers.find((b) => b.id === brokerId);
  // Only the broker's own prices exist for a market Deriv doesn't have (e.g. USTECm).
  const brokerOnly = markets.fromBroker && !dataSymbol;
  const marketLabel = markets.options.find((o) => o.value === market)?.label ?? market;
  const [mt5Symbol, setMt5Symbol] = useState("");
  const [priceSource, setPriceSource] = useState<"broker" | "deriv">("broker");
  const [multiplier, setMultiplier] = useState<number>(AUTO_MULTIPLIER);
  const [startNow, setStartNow] = useState(!prefs.bot_defaults.start_paused);
  const isMt5 = usesOwnSymbols(broker?.kind);
  const platform = brokerKindName(broker?.kind ?? "mt5");
  const killOn = state?.settings.kill_switch ?? false;


  if (!brokers.length) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">Connect a broker account first — every bot trades on one of your accounts.</p>
        <Button asChild className="w-full">
          <Link href="/dashboard/brokers?connect=1">Connect a broker account</Link>
        </Button>
      </div>
    );
  }

  const deploy = async () => {
    if (
      startNow &&
      broker &&
      !broker.is_demo &&
      !(await confirm({
        title: "Start this script on a REAL-money account?",
        description: `${broker.label} trades real money. Test new scripts on a demo account first.`,
        confirmLabel: "Start with real money",
        danger: true,
      }))
    ) {
      return;
    }
    onBusy(true);
    onError(null);
    try {
      const bot = await api<Bot>("/api/bots", "POST", {
        name: name.trim() || `Script · ${marketLabel} ${timeframeLabel(timeframe)}`,
        source: "builtin",
        strategy_id: "script",
        script: code,
        strategy_params: params,
        broker_account_id: brokerId,
        symbol: isMt5 ? mt5Symbol.trim() : market,
        // Deriv's same market for charts and the Deriv price feed; the broker's name when Deriv doesn't have it.
        data_symbol: dataSymbol ?? market,
        timeframe,
        ...riskBody(risk),
        deriv_multiplier: multiplier,
        trail,
        price_source: isMt5 ? (brokerOnly ? "broker" : priceSource) : "deriv",
        start: startNow,
      });
      await refresh();
      toast(bot.status === "running" ? `${bot.name} is running` : `${bot.name} created (paused)`, "success");
      router.push("/dashboard/bots");
    } catch (e) {
      onError((e as Error).message);
    } finally {
      onBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <FieldBox>
        {/* The same market and timeframe as the Test tab, shown here so the bot is created on the one you mean. */}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Account" className="col-span-2">
            <div className="flex items-center gap-2">
              <AccountSelect brokers={brokers} value={brokerId} onChange={onBrokerId} />
            </div>
          </Field>
          <Field label="Market" className="col-span-2" {...marketProps}>
            <MarketSelect className={selectClass} value={market} options={markets.options} onChange={onMarket} />
          </Field>
          <Field label="Timeframe" className="col-span-2">
            <select className={selectClass} value={timeframe} onChange={(e) => onTimeframe(Number(e.target.value))}>
              {TIMEFRAMES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Bot name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Vol 75 EMA cross" maxLength={60} />
        </Field>
        {isMt5 && (
          <Field
            label="Price feed"
            hint={
              brokerOnly || priceSource === "broker"
                ? `The script reads ${broker?.kind === "mt5" ? "this MT5 account's own candles (needs bridge EA v2)" : `${platform}'s own candles`}.${markets.fromBroker ? " Tests use the same candles." : " Tests use Deriv's history."}`
                : "The script reads Deriv's candles for the same market."
            }
          >
            <select className={selectClass} value={brokerOnly ? "broker" : priceSource} onChange={(e) => setPriceSource(e.target.value as "broker" | "deriv")}>
              <option value="broker">{platform} prices (recommended)</option>
              {!brokerOnly && <option value="deriv">Deriv market data</option>}
            </select>
          </Field>
        )}
        {isMt5 && (
          <Field label={`${platform} symbol`}>
            {/* Filled in with this account's own name for the market (XAUUSD → XAUUSDm on Exness). */}
            <BrokerSymbolInput
              brokerId={brokerId}
              value={mt5Symbol}
              onChange={(s) => setMt5Symbol(s)}
              suggested={markets.fromBroker ? market : brokerSymbolFor(broker?.kind, market) || genericSymbol(market)}
              placeholder={broker?.kind === "oanda" ? "e.g. EUR_USD" : broker?.kind === "binance" || broker?.kind === "bybit" ? "e.g. BTCUSDT" : "e.g. EURUSDm"}
              hint={SYMBOL_HINTS[broker?.kind ?? "mt5"]}
            />
          </Field>
        )}
        <RiskField value={risk} onChange={onRisk} currency={broker?.currency} />
        <TrailField value={trail} onChange={onTrail} riskAmount={risk.mode === "amount" ? risk.amount : null} currency={broker?.currency} />
        {!isMt5 && (
          <MultiplierField symbol={market} value={multiplier} onChange={setMultiplier} />
        )}
      </FieldBox>
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          Trades {isMt5 ? mt5Symbol || `the ${platform} symbol` : marketLabel} on {timeframeLabel(timeframe)} candles
          <InfoTip label="what this bot trades">
            The same market and timeframe as the Test tab. Stops come from your script or the stop setting on the Test tab. If the script has onAlert,
            find its TradingView webhook on the bot&apos;s page.
          </InfoTip>
        </p>
        <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm">
          <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} className="h-5 w-5 accent-[#85BB65]" />
          Start trading right away
        </label>
        {startNow && killOn && <p className="text-xs text-amber-300">The kill switch is on, so the bot will be created paused.</p>}
        <Button onClick={deploy} disabled={disabled || !brokerId || (isMt5 && !mt5Symbol.trim()) || Boolean(riskError(risk)) || (trail !== null && !sanitizeTrail(trail))} className="h-12 w-full text-[15px] font-bold">
          <Rocket /> {busy ? "Creating…" : startNow ? "Create and start bot" : "Create bot (paused)"}
        </Button>
    </div>
  );
}

function Reference() {
  const [open, setOpen] = useState(false);
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <AsideTitle icon={BookOpen}>How scripts work</AsideTitle>
        <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
          {open ? "Hide" : "Show"}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Scripts are JavaScript. Define <code className="text-foreground">onBar(i)</code>; it runs once for every closed candle and returns{" "}
        <code className="text-profit">&quot;buy&quot;</code>, <code className="text-loss">&quot;sell&quot;</code>,{" "}
        <code className="text-foreground">&quot;close&quot;</code>, or nothing to hold. Every trade gets a stop of ATR(14) × your stop setting, and
        Risk Guard sizes it.
      </p>
      {open && (
        <dl className="space-y-2 text-xs">
          {SCRIPT_REFERENCE.map((r) => (
            <div key={r.name}>
              <dt className="font-mono text-foreground">{r.name}</dt>
              <dd className="text-muted-foreground">{r.detail}</dd>
            </div>
          ))}
          <div className="rounded-lg bg-black/25 p-2 text-muted-foreground">
            Scripts run in a locked sandbox: no internet, files or keys, 3 seconds and 64 MB per run.
          </div>
        </dl>
      )}
    </section>
  );
}

function ScriptBotRow({ bot, broker, active }: { bot: Bot; broker: PublicBroker | undefined; active: boolean }) {
  const { busy, remove } = useBotActions(bot);
  const router = useRouter();
  return (
    <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] py-2.5 last:border-0">
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-ivory">{bot.name}</div>
        <div className="truncate text-xs text-muted-foreground">
          {bot.symbol} · {timeframeLabel(bot.timeframe)} ·{" "}
          <AccountName broker={broker} /> ·{" "}
          <span className={bot.status === "running" ? "text-profit" : "text-gold"}>{bot.status === "running" ? "Running" : "Paused"}</span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant={active ? "default" : "outline"} asChild>
          <Link href={`/dashboard/scripts?bot=${bot.id}`}>Edit</Link>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          className="text-muted-foreground hover:bg-loss/10 hover:text-loss max-lg:h-10"
          aria-label={`Delete ${bot.name}`}
          title="Delete bot"
          onClick={async () => {
            // Deleting the bot that's open in the editor: leave the editor on a blank slate.
            if ((await remove()) && active) router.replace("/dashboard/scripts");
          }}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}

function AlertTester({ code, params, market, timeframe }: { code: string; params: Record<string, number>; market: Record<string, string | undefined>; timeframe: number }) {
  const [alertJson, setAlertJson] = useState('{ "action": "buy", "price": 0 }');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    logs: string[];
    alert_decision: { action: string | null; stop: number | null; target: number | null; last_close: number | null; last_time: number | null };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      let alert: Record<string, unknown>;
      try {
        alert = JSON.parse(alertJson) as Record<string, unknown>;
      } catch {
        throw new Error("The alert must be valid JSON, like { \"action\": \"buy\" }.");
      }
      setResult(await api("/api/scripts/test", "POST", { code, params, ...market, timeframe, alert }));
    } catch (e) {
      setError((e as Error).message);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const d = result?.alert_decision;
  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          <Webhook className="h-4 w-4" /> Test a TradingView alert
        </span>
      }
      info={
        <>
          Sends a sample alert through your <code>onAlert(alert, i)</code> on the latest {timeframeLabel(timeframe)} candles. Add any fields your TradingView
          alert will send.
        </>
      }
    >
      <textarea
        value={alertJson}
        onChange={(e) => setAlertJson(e.target.value)}
        spellCheck={false}
        rows={3}
        aria-label="Sample alert JSON"
        className="mt-3 w-full rounded-xl border border-white/10 bg-black/30 p-3 font-mono text-base text-foreground outline-none focus:border-profit/40 sm:text-xs"
      />
      <Button variant="outline" onClick={run} disabled={busy} className="mt-2">
        {busy ? "Running…" : "Run onAlert"}
      </Button>
      {error && <pre className="mt-3 whitespace-pre-wrap rounded-xl bg-loss/10 px-3 py-2 font-mono text-xs text-loss">{error}</pre>}
      {d && (
        <div className="mt-3 rounded-xl bg-white/[0.03] p-3 text-sm">
          {d.action ? (
            <span>
              Decision:{" "}
              <b className={d.action === "buy" ? "text-profit" : d.action === "sell" ? "text-loss" : "text-foreground"}>{d.action.toUpperCase()}</b>
              {d.stop !== null && <> · stop {price(d.stop)}</>}
              {d.target !== null && <> · target {price(d.target)}</>}
            </span>
          ) : (
            <span className="text-muted-foreground">Decision: ignore this alert</span>
          )}
          {d.last_close !== null && (
            <span className="block text-xs text-muted-foreground">
              Latest close {price(d.last_close)}
              {d.last_time ? ` at ${new Date(d.last_time * 1000).toLocaleString()}` : ""}
            </span>
          )}
          {result.logs.length > 0 && <pre className="mt-2 font-mono text-xs text-muted-foreground">{result.logs.join("\n")}</pre>}
        </div>
      )}
    </Panel>
  );
}
