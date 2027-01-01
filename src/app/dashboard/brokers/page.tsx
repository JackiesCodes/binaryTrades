"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Check, Download, FlaskConical, Pencil, PlugZap, RefreshCw, Trash2, Wallet, X } from "lucide-react";

import { BrokerSymbolInput } from "@/components/app/broker-symbol";
import { useDashboard } from "@/components/app/dashboard-context";
import { useFeedback } from "@/components/app/feedback";
import { InfoTip } from "@/components/app/info-tip";
import { AccountName, BrokerStatusBadge, CopyRow, EmptyState, Field, PageSkeleton, Panel } from "@/components/app/widgets";
import { AsideTitle, FieldBox, IconTile, KV, Strip, Switcher, Workspace } from "@/components/app/workspace";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, brokerKindName, money, timeAgo } from "@/lib/client";
import type { PublicBroker } from "@/lib/trading/state";

export default function BrokersPage() {
  return (
    <Suspense>
      <BrokersPageInner />
    </Suspense>
  );
}

function BrokersPageInner() {
  const { state } = useDashboard();
  const params = useSearchParams();
  const [bridge, setBridge] = useState<{ key: string; label: string } | null>(null);
  const [kind, setKind] = useState<Platform>("deriv");
  const connectRef = useRef<HTMLDivElement>(null);
  const { toast } = useFeedback();

  useEffect(() => {
    if (params.get("connect")) setTimeout(() => connectRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    // Back from cTrader's sign-in.
    const added = params.get("ctrader");
    const failed = params.get("ctrader_error");
    if (added) toast(Number(added) === 1 ? "cTrader account connected" : `${added} cTrader accounts connected`, "success");
    if (failed) {
      setKind("ctrader");
      toast(failed, "error");
    }
    if (added || failed) window.history.replaceState(null, "", "/dashboard/brokers");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  if (!state) return <PageSkeleton />;
  const brokers = state.brokers;
  const attention = brokers.filter((b) => b.status !== "connected");
  const demoEq = brokers.filter((b) => b.is_demo).reduce((s, b) => s + b.equity, 0);
  const realEq = brokers.filter((b) => !b.is_demo).reduce((s, b) => s + b.equity, 0);
  const lastSync = brokers.map((b) => b.last_sync_at).filter(Boolean).sort().pop() ?? null;

  return (
    <Workspace
      asideFirstOnPhone={!brokers.length}
      strip={
        <Strip
          icon={PlugZap}
          title="Accounts"
          sub="Deriv · any MT5 or cTrader broker · OANDA · TradeLocker · crypto"
          stats={[
            { label: "Connected", value: String(brokers.length - attention.length) },
            { label: "Needs attention", value: String(attention.length), tone: attention.length ? "text-amber-300" : undefined },
            { label: "Demo equity", value: money(demoEq) },
            { label: "Real equity", value: money(realEq), tone: realEq ? "text-gold" : undefined },
            { label: "Last sync", value: lastSync ? timeAgo(lastSync) : "—" },
          ]}
        />
      }
      aside={
        <div ref={connectRef} className="flex scroll-mt-24 flex-col gap-3.5">
          <AsideTitle icon={PlugZap}>Connect broker</AsideTitle>
          <PlatformPicker value={kind} onChange={setKind} />
          {kind === "deriv" && <DerivConnect />}
          {kind === "mt5" && <Mt5Connect onCreated={setBridge} />}
          {kind === "ctrader" && <CTraderConnect />}
          {kind === "oanda" && <OandaConnect />}
          {kind === "tradelocker" && <TradeLockerConnect />}
          {(kind === "binance" || kind === "bybit") && <CryptoConnect key={kind} kind={kind} />}
          <div className="h-px bg-white/[0.06]" />
          <KV rows={[["Can trade", "Yes", "text-profit"], ["Can withdraw", "Never"], ["Keys stored", "Encrypted"]]} />
        </div>
      }
    >
      {bridge && <BridgeInstructions bridgeKey={bridge.key} label={bridge.label} onDone={() => setBridge(null)} />}
      {brokers.length ? (
        brokers.map((b) => <BrokerRow key={b.id} broker={b} onReconnect={() => connectRef.current?.scrollIntoView({ behavior: "smooth" })} />)
      ) : (
        <EmptyState>
          No accounts yet. Start with a demo account: Deriv, any MetaTrader 5 broker (like Exness), any cTrader broker, OANDA, TradeLocker, or
          Binance / Bybit futures.
        </EmptyState>
      )}
    </Workspace>
  );
}

/** The account's name, with a pencil to rename it in place. */
function AccountLabel({ broker }: { broker: PublicBroker }) {
  const { refresh } = useDashboard();
  const { toast } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(broker.label);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const label = name.trim();
    if (!label || label === broker.label) return setEditing(false);
    setBusy(true);
    try {
      await api(`/api/brokers/${broker.id}`, "PATCH", { label });
      await refresh();
      setEditing(false);
      toast("Account renamed", "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  if (!editing) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <AccountName broker={broker} className="truncate font-bold" />
        <button
          type="button"
          onClick={() => {
            setName(broker.label);
            setEditing(true);
          }}
          aria-label={`Rename ${broker.label}`}
          title="Rename"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-white/[0.06] hover:text-ivory"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      </span>
    );
  }
  return (
    <form
      className="flex items-center gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
        maxLength={40}
        autoFocus
        aria-label="Account name"
        className="h-9 w-48 font-bold"
      />
      <button type="submit" disabled={busy || !name.trim()} aria-label="Save name" className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-profit hover:bg-white/[0.06]">
        <Check className="h-4 w-4" />
      </button>
      <button type="button" onClick={() => setEditing(false)} aria-label="Cancel" className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-white/[0.06]">
        <X className="h-4 w-4" />
      </button>
    </form>
  );
}

function BrokerRow({ broker, onReconnect }: { broker: PublicBroker; onReconnect: () => void }) {
  const { refresh } = useDashboard();
  const { confirm, toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const act = async (method: "POST" | "DELETE") => {
    if (
      method === "DELETE" &&
      !(await confirm({
        title: `Disconnect ${broker.label}?`,
        description: "Bots using this account pause until you choose another account for them.",
        confirmLabel: "Disconnect",
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      await api(`/api/brokers/${broker.id}`, method);
      await refresh();
      toast(method === "DELETE" ? `${broker.label} disconnected` : "Account synced", "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const needsKeys = broker.kind !== "mt5" && broker.status === "error";
  return (
    <article className="grid gap-3 rounded-[18px] bg-panel p-4 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-center md:gap-5">
      <div className="min-w-0">
        <div className="flex items-center gap-3">
          <IconTile icon={Wallet} tone={broker.is_demo ? "muted" : "profit"} />
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <AccountLabel broker={broker} />
              <BrokerStatusBadge broker={broker} />
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {KIND_LINE[broker.kind] ?? brokerKindName(broker.kind)}
              {broker.login ? ` · ${broker.login}${broker.server ? ` · ${broker.server}` : ""}` : ""}
            </div>
          </div>
        </div>
        {broker.error && <div className="mt-2 text-xs text-amber-300">{broker.error}</div>}
        {CLOUD_KINDS.has(broker.kind) && broker.is_demo && broker.status === "connected" && <TestTrade broker={broker} />}
        <dl className="mt-3 grid grid-cols-3 gap-x-4 text-xs sm:w-fit sm:gap-x-8">
          {[
            ["Balance", money(broker.balance, broker.currency)],
            ["Equity", money(broker.equity, broker.currency)],
            ["Synced", broker.last_sync_at ? timeAgo(broker.last_sync_at) : "never"],
          ].map(([k, v]) => (
            <div key={k} className="min-w-0">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="truncate font-mono text-sm tabular-nums text-ivory">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div>
        {needsKeys && (
          <Button size="sm" onClick={onReconnect}>
            <RefreshCw /> Reconnect
          </Button>
        )}
      </div>
      <div className="flex gap-1 text-muted-foreground md:flex-col">
        {broker.kind !== "mt5" && (
          <button onClick={() => act("POST")} disabled={busy} className="inline-flex items-center justify-center rounded-lg p-1.5 max-lg:h-10 max-lg:w-10 hover:bg-white/[0.06] hover:text-ivory" aria-label="Sync now" title="Sync now">
            <RefreshCw className="h-4 w-4" />
          </button>
        )}
        <button onClick={() => act("DELETE")} disabled={busy} className="inline-flex items-center justify-center rounded-lg p-1.5 max-lg:h-10 max-lg:w-10 hover:bg-loss/10 hover:text-loss" aria-label="Disconnect" title="Disconnect">
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    </article>
  );
}

const CLOUD_KINDS = new Set(["metarpc", "metaapi", "ctrader", "oanda", "tradelocker", "binance", "bybit"]);

type TestStep = { step: string; ok: boolean; ms: number; detail: string };

/** One tiny demo trade, opened and closed at once, to prove the connection really trades. */
function TestTrade({ broker }: { broker: PublicBroker }) {
  const { refresh } = useDashboard();
  const [open, setOpen] = useState(false);
  const [symbol, setSymbol] = useState(broker.kind === "oanda" ? "EUR_USD" : broker.kind === "binance" || broker.kind === "bybit" ? "BTCUSDT" : "EURUSD");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; steps: TestStep[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api<{ ok: boolean; steps: TestStep[] }>(`/api/brokers/${broker.id}/test-trade`, "POST", { symbol: symbol.trim() }));
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="mt-3 inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-white/[0.06] px-3 text-xs font-semibold text-ivory hover:bg-white/[0.1]">
        <FlaskConical className="h-3.5 w-3.5" /> Test the connection
      </button>
    );
  }
  return (
    <div className="mt-3 space-y-2 rounded-xl bg-black/30 p-3">
      <Intro summary="One tiny buy, opened and closed in a few seconds. Demo accounts only.">
        Opens one tiny <b className="text-foreground">buy</b> (the smallest size, stop and target 0.1% away), checks it at the broker, then closes it —
        a few seconds, a few cents of spread. Watch it appear and close in your MT5 app. Demo accounts only.
      </Intro>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <BrokerSymbolInput
            brokerId={broker.id}
            value={symbol}
            onChange={(v) => setSymbol(v)}
            placeholder="Symbol, e.g. EURUSD"
            hint="Any name works: it's matched to this account's own (EURUSD → EURUSDm on Exness)."
          />
        </div>
        <Button onClick={run} disabled={busy || symbol.trim().length < 2} className="h-12 shrink-0">
          {busy ? "Testing…" : "Run test"}
        </Button>
      </div>
      {error && <p className="text-xs text-loss">{error}</p>}
      {result && (
        <ol className="space-y-1 text-xs">
          {result.steps.map((s) => (
            <li key={s.step} className="flex gap-2">
              <span className={s.ok ? "text-profit" : "text-loss"}>{s.ok ? "✓" : "✗"}</span>
              <span className="min-w-0">
                <b className="text-ivory">{s.step}</b> <span className="text-muted-foreground">({(s.ms / 1000).toFixed(1)}s)</span>
                <span className="block break-words text-muted-foreground">{s.detail}</span>
              </span>
            </li>
          ))}
          <li className={`pt-1 font-semibold ${result.ok ? "text-profit" : "text-loss"}`}>{result.ok ? "Connection works: binaryTrades can trade on this account." : "The test stopped at the step marked ✗."}</li>
        </ol>
      )}
    </div>
  );
}

const KIND_LINE: Record<string, string> = {
  deriv: "Deriv API",
  mt5: "MetaTrader 5 · bridge EA",
  metaapi: "MetaTrader 5 · cloud (MetaApi)",
  metarpc: "MetaTrader 5 · cloud (MetaRPC)",
  ctrader: "cTrader",
  oanda: "OANDA",
  tradelocker: "TradeLocker",
  binance: "Binance USDⓈ-M futures",
  bybit: "Bybit USDT perpetuals",
};

type Platform = "deriv" | "mt5" | "ctrader" | "oanda" | "tradelocker" | "binance" | "bybit";
const PLATFORMS: Array<{ value: Platform; label: string; sub: string }> = [
  { value: "deriv", label: "Deriv", sub: "Multipliers" },
  { value: "mt5", label: "MT5", sub: "Any MT5 broker" },
  { value: "ctrader", label: "cTrader", sub: "Any cTrader broker" },
  { value: "oanda", label: "OANDA", sub: "Forex & gold" },
  { value: "tradelocker", label: "TradeLocker", sub: "Prop & brokers" },
  { value: "binance", label: "Binance", sub: "Futures" },
  { value: "bybit", label: "Bybit", sub: "Perpetuals" },
];

function PlatformPicker({ value, onChange }: { value: Platform; onChange: (v: Platform) => void }) {
  return (
    <div role="tablist" aria-label="Broker platform" className="grid grid-cols-2 gap-1.5 min-[380px]:grid-cols-3">
      {PLATFORMS.map((p) => {
        const on = p.value === value;
        return (
          <button
            key={p.value}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(p.value)}
            className={`min-h-11 rounded-xl px-2.5 py-2 text-left transition-colors ${on ? "bg-white/[0.1] text-ivory ring-1 ring-gold/40" : "bg-black/30 text-muted-foreground hover:text-ivory"}`}
          >
            <span className="block text-[13px] font-semibold leading-tight">{p.label}</span>
            <span className="block truncate text-[11px] leading-tight opacity-70">{p.sub}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Posts a connect form; shows the broker's own error under the button. */
function useConnect() {
  const { refresh } = useDashboard();
  const { toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const connect = async (body: Record<string, unknown>, onOk?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ brokers: PublicBroker[] }>("/api/brokers", "POST", body);
      onOk?.();
      await refresh();
      const n = res.brokers.length;
      toast(n === 1 ? `${res.brokers[0]!.label} ${res.brokers[0]!.status === "waiting" ? "added — starting up" : "connected"}` : `${n} accounts connected`, "success");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, connect };
}

function useBrokerOptions() {
  const [options, setOptions] = useState<{ ctrader: boolean; metaapi_token: boolean } | null>(null);
  useEffect(() => {
    api<{ ctrader: boolean; metaapi_token: boolean }>("/api/brokers/options")
      .then(setOptions)
      .catch(() => setOptions({ ctrader: false, metaapi_token: false }));
  }, []);
  return options;
}

function Steps({ children }: { children: React.ReactNode }) {
  return <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">{children}</ol>;
}

function EnvSwitch<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }> }) {
  return <Switcher value={value} onChange={onChange} options={options.map((o) => ({ ...o, tone: o.value === "live" ? ("gold" as const) : undefined }))} />;
}

function ConnectButton({ busy, disabled, onClick, label = "Connect" }: { busy: boolean; disabled: boolean; onClick: () => void; label?: string }) {
  return (
    <Button onClick={onClick} disabled={busy || disabled} className="h-12 w-full text-[15px] font-bold">
      <PlugZap /> {busy ? "Checking…" : label}
    </Button>
  );
}

const LIVE_NOTE = "Start on demo. Real money trades for real once a bot runs on this account.";

function Mt5Connect({ onCreated }: { onCreated: (b: { key: string; label: string }) => void }) {
  const [method, setMethod] = useState<"metarpc" | "cloud" | "ea">("metarpc");
  return (
    <div className="space-y-3">
      <Switcher
        value={method}
        onChange={setMethod}
        options={[
          { value: "metarpc", label: "MetaRPC" },
          { value: "cloud", label: "MetaApi" },
          { value: "ea", label: "Bridge EA" },
        ]}
      />
      {method === "metarpc" ? <MetaRpcConnect /> : method === "cloud" ? <MetaApiConnect /> : <ExnessConnect onCreated={onCreated} />}
    </div>
  );
}

function MetaRpcConnect() {
  const { busy, error, connect } = useConnect();
  const [key, setKey] = useState("");
  const cleanKey = key.replace(/\s+/g, "");
  const keyProblem = !cleanKey
    ? null
    : cleanKey.startsWith("eyJ")
      ? "That looks like a MetaApi token. For MetaRPC, copy the key from MetaRPC → API keys (it starts with mrpc_)."
      : !/^mrpc_[A-Za-z0-9_-]{16,}$/.test(cleanKey)
        ? `This doesn't look like a whole MetaRPC API key (${cleanKey.length} characters). It starts with mrpc_ — copy all of it.`
        : null;
  return (
    <div className="space-y-3">
      <Intro summary=<>MT5 in the cloud, no PC or VPS. MetaRPC bills about <b className="text-foreground">$4 per terminal per month</b>.</>>
        Your MT5 account runs in the cloud at <b className="text-foreground">MetaRPC</b> (mrpc.pro): bots open trades on binaryTrades and the same
        trade opens in your MT5 at once — on your phone&apos;s MT5 app too. No PC or VPS. Works with any MT5 broker (Exness, Deriv MT5, ...). MetaRPC
        bills about <b className="text-foreground">$4 per terminal per month</b> from its prepaid balance.
      </Intro>
      <Steps>
        <li>
          In MetaRPC open <b className="text-foreground">Terminals</b> and connect your MT5 account (login, trading password, server). Wait until it shows
          Connected.
        </li>
        <li>
          Open <b className="text-foreground">API keys</b>, create a key with <b className="text-foreground">Full access</b> (read-only keys can&apos;t
          trade) and copy all of it — it starts with <code>mrpc_</code>.
        </li>
        <li>Paste it below. Every MT5 terminal on that key is added; each shows up here with its balance.</li>
      </Steps>
      <FieldBox>
        <Input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="MetaRPC API key (mrpc_…)" autoComplete="off" aria-label="MetaRPC API key" />
      </FieldBox>
      {keyProblem && <p className="text-xs text-amber-300">{keyProblem}</p>}
      <p className="text-xs text-muted-foreground">
        Your MT5 password stays with MetaRPC; binaryTrades keeps only the API key, encrypted. {LIVE_NOTE}
      </p>
      {error && <p className="text-sm text-loss">{error}</p>}
      <ConnectButton busy={busy} disabled={cleanKey.length < 16} onClick={() => connect({ kind: "metarpc", key: cleanKey }, () => setKey(""))} />
    </div>
  );
}

function MetaApiConnect() {
  const options = useBrokerOptions();
  const { busy, error, connect } = useConnect();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [server, setServer] = useState("");
  const [token, setToken] = useState("");
  const needToken = options !== null && !options.metaapi_token;
  const cleanToken = token.replace(/\s+/g, "");
  // MetaApi tokens are long JWTs ("eyJ…"); catch a password, account ID or half-copied token before sending it.
  const tokenProblem =
    cleanToken && !(/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(cleanToken) && cleanToken.length > 100)
      ? `This doesn't look like a MetaApi API token (${cleanToken.length} characters). The token starts with eyJ and is several hundred characters long — copy all of it.`
      : null;
  return (
    <div className="space-y-3">
      <Intro summary="MT5 in the cloud, nothing to install.">
        Your MT5 account runs in the cloud through <b className="text-foreground">MetaApi</b>: bots open trades on binaryTrades and the same trade
        opens in your MT5 at once — on your phone&apos;s MT5 app too. Nothing to install, no PC or VPS to keep on. Works with any MT5 broker (Exness,
        Deriv MT5, IC Markets, ...).
      </Intro>
      <Steps>
        <li>
          Find your MT5 <b className="text-foreground">login</b>, <b className="text-foreground">password</b> (the trading one, not the investor one)
          and <b className="text-foreground">server</b> — in the MT5 app under <i>Settings → Accounts</i>, or in your broker&apos;s email.
        </li>
        {needToken && (
          <li>
            Create a free account at <b className="text-foreground">app.metaapi.cloud</b>, open its <b className="text-foreground">API token</b> page,
            generate a token and copy <b className="text-foreground">all</b> of it — a long code starting with <code>eyJ</code>. Not your MetaApi
            password or account ID. (MetaApi bills its cloud time to that account.)
          </li>
        )}
        <li>Paste them below. The first connection takes a few minutes; this page shows “Connected” when it&apos;s online.</li>
      </Steps>
      <FieldBox>
        <Input value={login} onChange={(e) => setLogin(e.target.value.replace(/\D/g, ""))} placeholder="MT5 login (number)" inputMode="numeric" autoComplete="off" aria-label="MT5 login" />
        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="MT5 password" autoComplete="off" aria-label="MT5 password" />
        <Input value={server} onChange={(e) => setServer(e.target.value)} placeholder="Server, e.g. Exness-MT5Trial9" autoComplete="off" aria-label="MT5 server" />
        {needToken && (
          <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="MetaApi API token" autoComplete="off" aria-label="MetaApi API token" />
        )}
      </FieldBox>
      {needToken && tokenProblem && <p className="text-xs text-amber-300">{tokenProblem}</p>}
      <p className="text-xs text-muted-foreground">The password goes to MetaApi to log in to MT5. binaryTrades doesn&apos;t keep it.</p>
      {error && <p className="text-sm text-loss">{error}</p>}
      <ConnectButton
        busy={busy}
        disabled={login.length < 3 || password.length < 4 || server.trim().length < 3 || (needToken && !cleanToken)}
        onClick={() => connect({ kind: "metaapi", login, password, server: server.trim(), ...(needToken ? { token: cleanToken } : {}) }, () => setPassword(""))}
      />
    </div>
  );
}

function CTraderConnect() {
  const options = useBrokerOptions();
  return (
    <div className="space-y-3">
      <Intro summary="Sign in at cTrader and tick the accounts to add.">
        Works with every cTrader broker (IC Markets, Pepperstone, FxPro, Fusion, ...). Sign in at cTrader, tick the accounts binaryTrades may
        trade, and you&apos;re back here — no keys or passwords to copy.
      </Intro>
      {options && !options.ctrader ? (
        <p className="rounded-lg bg-amber-300/10 px-3 py-2 text-xs text-amber-300">
          cTrader isn&apos;t switched on for this site yet. The site owner registers an app at openapi.ctrader.com and adds its client ID and
          secret.
        </p>
      ) : (
        <Button asChild className="h-12 w-full text-[15px] font-bold">
          <a href="/api/brokers/ctrader/start">
            <PlugZap /> Sign in with cTrader
          </a>
        </Button>
      )}
      <p className="text-xs text-muted-foreground">Each account you tick (demo and real) is added separately. {LIVE_NOTE}</p>
    </div>
  );
}

function OandaConnect() {
  const { busy, error, connect } = useConnect();
  const [env, setEnv] = useState<"practice" | "live">("practice");
  const [token, setToken] = useState("");
  return (
    <div className="space-y-3">
      <Intro summary="Forex, gold and indices on OANDA.">
        Forex, gold and indices on OANDA, sized in units from your risk, with stop-loss and take-profit on every trade.
      </Intro>
      <EnvSwitch value={env} onChange={setEnv} options={[{ value: "practice", label: "Practice (demo)" }, { value: "live", label: "Live" }]} />
      <Steps>
        <li>
          Sign in to OANDA&apos;s <b className="text-foreground">Hub</b> ({env === "practice" ? "practice account" : "live account"}) → <b className="text-foreground">Tools → API</b>{" "}
          (or <i>Manage API Access</i>) → <b className="text-foreground">Generate</b>.
        </li>
        <li>Paste the token below. Every OANDA account it can reach is added.</li>
      </Steps>
      <FieldBox>
        <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="OANDA API token" autoComplete="off" aria-label="OANDA API token" />
      </FieldBox>
      {env === "live" && <p className="text-xs text-gold">{LIVE_NOTE}</p>}
      {error && <p className="text-sm text-loss">{error}</p>}
      <ConnectButton busy={busy} disabled={token.trim().length < 20} onClick={() => connect({ kind: "oanda", token: token.trim(), env }, () => setToken(""))} />
    </div>
  );
}

function TradeLockerConnect() {
  const { busy, error, connect } = useConnect();
  const [env, setEnv] = useState<"demo" | "live">("demo");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [server, setServer] = useState("");
  return (
    <div className="space-y-3">
      <Intro summary="For brokers and prop firms on TradeLocker.">
        For brokers and prop firms on TradeLocker. Use the same login as the TradeLocker web app; it is stored encrypted, so binaryTrades can stay
        signed in.
      </Intro>
      <EnvSwitch value={env} onChange={setEnv} options={[{ value: "demo", label: "Demo" }, { value: "live", label: "Live" }]} />
      <FieldBox>
        <Input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="TradeLocker email" autoComplete="off" aria-label="TradeLocker email" />
        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="TradeLocker password" autoComplete="off" aria-label="TradeLocker password" />
        <Input value={server} onChange={(e) => setServer(e.target.value)} placeholder="Server, as on the TradeLocker sign-in page" autoComplete="off" aria-label="TradeLocker server" />
      </FieldBox>
      <p className="text-xs text-muted-foreground">
        TradeLocker sizing is checked for forex and gold pairs; other markets are refused rather than guessed. {env === "live" ? LIVE_NOTE : ""}
      </p>
      {error && <p className="text-sm text-loss">{error}</p>}
      <ConnectButton
        busy={busy}
        disabled={email.trim().length < 3 || !password || server.trim().length < 2}
        onClick={() => connect({ kind: "tradelocker", email: email.trim(), password, server: server.trim(), env }, () => setPassword(""))}
      />
    </div>
  );
}

function CryptoConnect({ kind }: { kind: "binance" | "bybit" }) {
  const { busy, error, connect } = useConnect();
  const name = kind === "binance" ? "Binance" : "Bybit";
  const [env, setEnv] = useState<"demo" | "testnet" | "live">("demo");
  const [key, setKey] = useState("");
  const [secret, setSecret] = useState("");
  const envs: Array<{ value: "demo" | "testnet" | "live"; label: string }> =
    kind === "bybit"
      ? [{ value: "demo", label: "Demo trading" }, { value: "testnet", label: "Testnet" }, { value: "live", label: "Live" }]
      : [{ value: "demo", label: "Demo trading" }, { value: "live", label: "Live" }];
  return (
    <div className="space-y-3">
      <Intro summary={kind === "binance" ? "USDⓈ-M futures, one-way mode." : "USDT perpetuals, one-way mode."}>
        {kind === "binance" ? "USDⓈ-M futures (BTCUSDT, ETHUSDT, ...)" : "USDT perpetuals (BTCUSDT, ETHUSDT, ...)"}, one-way mode. The stop and
        target are placed at {name} with every trade, so they hold even if binaryTrades is offline.
      </Intro>
      <EnvSwitch value={env} onChange={setEnv} options={envs} />
      <Steps>
        <li>
          In {name} {env === "live" ? "" : env === "demo" ? "Demo Trading " : "Testnet "}→ <b className="text-foreground">API Management</b> → create a
          key with <b className="text-foreground">{kind === "binance" ? "Futures" : "Contracts / Derivatives"} trading</b> only.
        </li>
        <li>
          Never tick <b className="text-foreground">Withdrawals</b>. binaryTrades runs on changing cloud addresses, so leave the IP list open or the key
          will be refused.
        </li>
      </Steps>
      <FieldBox>
        <Input value={key} onChange={(e) => setKey(e.target.value)} placeholder="API key" autoComplete="off" aria-label={`${name} API key`} />
        <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="API secret" autoComplete="off" aria-label={`${name} API secret`} />
      </FieldBox>
      {env === "live" && <p className="text-xs text-gold">{LIVE_NOTE}</p>}
      {error && <p className="text-sm text-loss">{error}</p>}
      <ConnectButton
        busy={busy}
        disabled={key.trim().length < 10 || secret.trim().length < 10}
        onClick={() => connect({ kind, key: key.trim(), secret: secret.trim(), env }, () => setSecret(""))}
      />
    </div>
  );
}

function ExnessConnect({ onCreated }: { onCreated: (b: { key: string; label: string }) => void }) {
  const { refresh } = useDashboard();
  const { toast } = useFeedback();
  const [label, setLabel] = useState("Exness MT5");
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    try {
      const res = await api<{ bridge_key: string; broker: PublicBroker }>("/api/brokers", "POST", { kind: "mt5", label });
      onCreated({ key: res.bridge_key, label: res.broker.label });
      await refresh();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Intro summary="Runs through a small EA in your MT5 terminal.">
        Exness trades through MetaTrader 5. You run the small <b className="text-foreground">binaryTrades Bridge</b> EA in your MT5 terminal; it
        executes the orders and reports positions back here. Works with any MT5 broker (Deriv MT5 too).
      </Intro>
      <FieldBox>
        <Field label="Account name">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={create} disabled={busy}>
            {busy ? "Creating…" : "Generate bridge key"}
          </Button>
          <Button variant="outline" asChild>
            <a href="/downloads/BinaryTradesBridge.mq5" download>
              <Download /> Download EA
            </a>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          The MT5 terminal must stay running for bots to trade. A Windows VPS keeps it online 24/7.
        </p>
      </FieldBox>
      <p className="rounded-lg bg-gold/[0.08] px-3 py-2 text-xs text-gold">
        Bridge EA v2: bots and scripts can trade on your MT5 broker&apos;s own prices. If you installed the EA before, download it again, replace the
        old file and recompile.
      </p>
    </div>
  );
}

function BridgeInstructions({ bridgeKey, label, onDone }: { bridgeKey: string; label: string; onDone: () => void }) {
  const url = typeof window === "undefined" ? "" : window.location.origin;
  return (
    <Panel title={`Finish connecting ${label}`} className="border-seal">
      <p className="mb-3 text-sm text-amber-300">Copy the bridge key now — it is shown only once.</p>
      <div className="space-y-3">
        <CopyRow label="Server URL" value={url} />
        <CopyRow label="Bridge key" value={bridgeKey} />
      </div>
      <ol className="mt-4 list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground">
        <li>
          In MT5: <b className="text-foreground">File → Open Data Folder → MQL5 → Experts</b>, copy <code>BinaryTradesBridge.mq5</code> there, then
          right-click it in the Navigator → <b className="text-foreground">Compile</b> (or open it in MetaEditor and press F7).
        </li>
        <li>
          <b className="text-foreground">Tools → Options → Expert Advisors</b>: tick <i>Allow algorithmic trading</i> and <i>Allow WebRequest for listed URL</i>, and
          add <code>{url}</code>.
        </li>
        <li>Drag <b className="text-foreground">BinaryTradesBridge</b> onto any one chart. Paste the Server URL and Bridge key into its inputs and press OK.</li>
        <li>Make sure the <b className="text-foreground">Algo Trading</b> button in the toolbar is green. This page shows “Connected” within a few seconds.</li>
      </ol>
      <Button variant="outline" className="mt-4" onClick={onDone}>
        I&apos;ve saved the key
      </Button>
    </Panel>
  );
}

function DerivConnect() {
  const { refresh } = useDashboard();
  const { toast } = useFeedback();
  const [token, setToken] = useState("");
  const [appId, setAppId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ brokers: PublicBroker[] }>("/api/brokers", "POST", { kind: "deriv", token, app_id: appId.trim() });
      setToken("");
      await refresh();
      const n = res.brokers.length;
      toast(n === 1 ? `${res.brokers[0]!.label} connected` : `${n} Deriv accounts connected`, "success");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Intro summary="Deriv forex, gold, crypto and synthetic indices.">
        Trades Deriv forex, gold, crypto and Volatility indices as <b className="text-foreground">Multiplier</b> contracts, with stop-loss
        and take-profit set on every trade.
      </Intro>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>
          Sign in at <b className="text-foreground">developers.deriv.com</b> with your Deriv login and register an app — copy its{" "}
          <b className="text-foreground">App ID</b>.
        </li>
        <li>
          Create a <b className="text-foreground">Personal Access Token</b> with the <b className="text-foreground">trade</b> scope only (never
          payment).
        </li>
        <li>Paste both below. Each Deriv Options account the token can reach (demo and real) is connected separately.</li>
      </ol>
      <FieldBox>
        <Input value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="App ID" autoComplete="off" aria-label="Deriv App ID" />
        <Input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="Personal Access Token"
          autoComplete="off"
          aria-label="Deriv Personal Access Token"
        />
      </FieldBox>
      {error && <p className="text-sm text-loss">{error}</p>}
      <Button onClick={connect} disabled={busy || token.length < 8 || !appId.trim()} className="h-12 w-full text-[15px] font-bold">
        <PlugZap /> {busy ? "Checking…" : "Connect"}
      </Button>
    </div>
  );
}

/** A one-line summary with the full explanation behind an ⓘ. */
function Intro({ summary, children }: { summary: React.ReactNode; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-1 text-sm text-muted-foreground">
      <span className="min-w-0">{summary}</span>
      <InfoTip label="this connection">{children}</InfoTip>
    </p>
  );
}
