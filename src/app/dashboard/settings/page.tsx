"use client";

import Link from "next/link";
import { Suspense, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  Bell,
  Bot as BotIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  Gauge,
  Globe,
  KeyRound,
  Layers,
  Mail,
  MoonStar,
  Octagon,
  Palette,
  PlugZap,
  Search,
  ShieldCheck,
  ShieldAlert,
  Signal,
  Timer,
  UserRound,
  Wifi,
} from "lucide-react";

import { DeletePanel, DetailsPanel, PasswordPanel, SessionsPanel, type Profile } from "@/components/app/account-panels";
import { RiskField, riskBody, riskError, riskValueOf, type RiskValue } from "@/components/app/bot-parts";
import { useDashboard } from "@/components/app/dashboard-context";
import { useFeedback } from "@/components/app/feedback";
import { useKillSwitch } from "@/components/app/kill-switch";
import { NotificationsPanel } from "@/components/app/notifications-panel";
import { AccountName, PageSkeleton, Panel, bookClass, selectClass } from "@/components/app/widgets";
import { ThemeSwitcher } from "@/components/theme";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api, brokerKindName, money, timeAgo } from "@/lib/client";
import { devicePrefs, setDevicePrefs, type DevicePrefs } from "@/lib/device-prefs";
import type { PrefsPatch, UserPrefs } from "@/lib/prefs";
import { TIMEFRAMES } from "@/lib/trading/symbols";
import { cn } from "@/lib/utils";
import { InfoTip } from "@/components/app/info-tip";

type SectionId = "profile" | "security" | "risk" | "bots" | "brokers" | "alerts" | "appearance" | "privacy";

const GROUPS: Array<{ label: string; items: Array<{ id: SectionId; label: string; icon: typeof UserRound; find: string; hint: string }> }> = [
  {
    label: "Account",
    items: [
      { id: "profile", label: "Profile", icon: UserRound, find: "name email time zone timezone", hint: "Name, email, time zone" },
      { id: "security", label: "Sign-in & devices", icon: KeyRound, find: "password sign in sign out devices security new sign-in email", hint: "Password, devices, sign-in alerts" },
    ],
  },
  {
    label: "Trading",
    items: [
      { id: "risk", label: "Risk Guard", icon: ShieldCheck, find: "daily loss limit drawdown max open trades per bot kill switch per account limits risk", hint: "Loss limits, drawdown, kill switch" },
      { id: "bots", label: "Bot defaults", icon: BotIcon, find: "timeframe risk per trade protect profits trailing start paused confirm real orders new bots", hint: "What new bots start with" },
      { id: "brokers", label: "Brokers", icon: PlugZap, find: "brokers accounts deriv mt5 metarpc connect", hint: "Your connected accounts" },
    ],
  },
  {
    label: "Alerts",
    items: [{ id: "alerts", label: "Notifications", icon: Bell, find: "notifications email alerts trades problems daily summary weekly report broker disconnected quiet hours push", hint: "Phone alerts, summary time, quiet hours" }],
  },
  {
    label: "App",
    items: [
      { id: "appearance", label: "Appearance & data", icon: Palette, find: "theme light dark system open on dashboard amounts rounded data saver refresh", hint: "Theme, data saver, refresh" },
      { id: "privacy", label: "Privacy & account", icon: Download, find: "download export csv spreadsheet data delete account", hint: "Download your data, delete account" },
    ],
  },
];
const SECTIONS = GROUPS.flatMap((g) => g.items);

export default function SettingsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Settings />
    </Suspense>
  );
}

function Settings() {
  const { state } = useDashboard();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [query, setQuery] = useState("");
  const asked = params.get("s") as SectionId | null;
  // Phones: no section chosen = the list of sections (like a phone's own Settings app).
  // Larger screens always show a section next to the menu (Profile first).
  const chosen = SECTIONS.some((s) => s.id === asked);
  const section: SectionId = chosen ? asked! : "profile";

  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () => (q ? SECTIONS.filter((s) => `${s.label} ${s.find}`.toLowerCase().includes(q)) : SECTIONS),
    [q],
  );
  const isDesktop = () => window.matchMedia("(min-width: 1024px)").matches;
  // Phones push a page (so Back returns to the list); larger screens just swap the panel.
  const go = (id: SectionId) => {
    if (isDesktop()) router.replace(`${pathname}?s=${id}`, { scroll: false });
    else {
      router.push(`${pathname}?s=${id}`);
      window.scrollTo(0, 0);
    }
  };
  const back = () => router.push(pathname);
  // Larger screens: searching jumps to the first section that has it (phones filter the list instead).
  useEffect(() => {
    if (q && matches.length && !matches.some((m) => m.id === section) && isDesktop()) go(matches[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, matches]);

  if (!state) return <PageSkeleton />;
  const current = SECTIONS.find((s) => s.id === section)!;

  return (
    <div className="mx-auto w-full max-w-6xl">
      <div className={cn("mb-5 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between", chosen ? "hidden lg:flex" : "flex")}>
        <div>
          <h1 className="text-2xl font-bold text-ivory sm:text-3xl">Settings</h1>
          <p className="text-sm text-muted-foreground">Everything you can change, in one place.</p>
        </div>
        <label className="relative block sm:w-80">
          <span className="sr-only">Find a setting</span>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a setting: daily loss, theme, email…" className="h-11 pl-9" />
        </label>
      </div>

      <div className="flex flex-col gap-5 lg:flex-row lg:items-start">
        <nav aria-label="Settings sections" className="lg:sticky lg:top-4 lg:w-56 lg:shrink-0">
          {/* Phones: grouped list of sections to tap into. Larger screens: the menu beside the section. */}
          {!chosen && (
            <div className="space-y-5 lg:hidden">
              {GROUPS.map((g) => {
                const items = g.items.filter((i) => matches.includes(i));
                if (!items.length) return null;
                return (
                  <div key={g.label}>
                    <div className="px-4 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g.label}</div>
                    <div className="overflow-hidden rounded-[18px] bg-panel">
                      {items.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => go(s.id)}
                          className="flex min-h-[60px] w-full items-center gap-3 border-t border-white/[0.06] px-4 py-2.5 text-left first:border-t-0 active:bg-white/[0.05]"
                        >
                          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-profit/12 text-profit">
                            <s.icon className="h-[18px] w-[18px]" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-[15px] font-medium text-ivory">{s.label}</span>
                            <span className="block truncate text-xs text-muted-foreground">{s.hint}</span>
                          </span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div className="hidden lg:block">
            {GROUPS.map((g) => {
              const items = g.items.filter((i) => matches.includes(i));
              if (!items.length) return null;
              return (
                <div key={g.label} className="mb-3">
                  <div className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g.label}</div>
                  {items.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => go(s.id)}
                      aria-current={s.id === section ? "page" : undefined}
                      className={cn(
                        "flex h-10 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm",
                        s.id === section ? "bg-profit/15 font-semibold text-profit" : "text-ivory/80 hover:bg-white/[0.05]",
                      )}
                    >
                      <s.icon className="h-4 w-4" /> {s.label}
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
          {q && !matches.length && <p className="px-3 text-sm text-muted-foreground">No setting matches “{query}”.</p>}
        </nav>

        <main className={cn("min-w-0 flex-1 space-y-4", !chosen && "hidden lg:block")} aria-labelledby="settings-title">
          <button
            type="button"
            onClick={back}
            className="-ml-2 -mt-1 inline-flex min-h-11 items-center gap-1 rounded-xl px-2 text-[15px] font-medium text-profit lg:hidden"
          >
            <ChevronLeft className="h-5 w-5" /> Settings
          </button>
          <h2 id="settings-title" className="text-2xl font-bold text-ivory lg:text-xl">
            {current.label}
          </h2>
          {section === "profile" && <ProfileSection />}
          {section === "security" && <SecuritySection />}
          {section === "risk" && <RiskSection />}
          {section === "bots" && <BotDefaultsSection />}
          {section === "brokers" && <BrokersSection />}
          {section === "alerts" && <AlertsSection />}
          {section === "appearance" && <AppearanceSection />}
          {section === "privacy" && <PrivacySection />}
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Building blocks

/** Saves one or more choices straight away (no Save button), with a short confirmation. */
function useSavePrefs() {
  const { refresh } = useDashboard();
  const { toast } = useFeedback();
  const [busy, setBusy] = useState(false);
  const save = async (patch: PrefsPatch, done = "Saved") => {
    setBusy(true);
    try {
      await api("/api/settings", "PATCH", { prefs: patch });
      await refresh();
      toast(done, "success");
      return true;
    } catch (e) {
      toast((e as Error).message, "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { save, busy };
}

function useProfile() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Profile>("/api/me").then(setProfile, (e: Error) => setError(e.message));
  }, []);
  return { profile, setProfile, error };
}

function Row({
  icon: Icon,
  title,
  about,
  note,
  children,
  className,
}: {
  icon: typeof UserRound;
  title: React.ReactNode;
  /** What the setting does, behind an ⓘ next to the title. */
  about?: React.ReactNode;
  /** Always on show: status, safety, why it can't be used. */
  note?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-3 border-t border-white/[0.06] py-3.5 first:border-t-0 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-5", className)}>
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-black/25 text-muted-foreground">
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <div className="flex items-center gap-1 text-sm font-semibold text-ivory">
            {title}
            {about && <InfoTip label={typeof title === "string" ? title : "this setting"}>{about}</InfoTip>}
          </div>
          {note && <div className="text-xs leading-relaxed text-muted-foreground">{note}</div>}
        </div>
      </div>
      {children && <div className="shrink-0 pl-12 sm:pl-0">{children}</div>}
    </div>
  );
}

function Toggle({ on, onChange, disabled, label }: { on: boolean; onChange: (on: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cn(
        "relative inline-flex h-7 w-12 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-profit disabled:opacity-40",
        on ? "bg-profit" : "bg-white/15",
      )}
    >
      <span className={cn("absolute h-5 w-5 rounded-full bg-[rgb(255,255,255)] shadow transition-all", on ? "left-6" : "left-1")} />
    </button>
  );
}

function Pick<T extends string | number>({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: {
  value: T;
  options: Array<{ value: T; label: string; className?: string }>;
  onChange: (v: T) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <select
      aria-label={label}
      className={cn(selectClass, "sm:w-56", className)}
      value={String(value)}
      disabled={disabled}
      onChange={(e) => {
        const o = options.find((x) => String(x.value) === e.target.value);
        if (o) onChange(o.value);
      }}
    >
      {options.map((o) => (
        <option key={String(o.value)} value={String(o.value)} className={o.className}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => ({ value: h, label: `${String(h).padStart(2, "0")}:00` }));

function deviceZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function zoneList(): string[] {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC", "Africa/Gaborone", "Africa/Johannesburg", "Europe/London", "America/New_York", "Asia/Tokyo"];
  }
}

function zoneLabel(tz: string): string {
  try {
    const off = new Intl.DateTimeFormat("en", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value;
    return `${tz.replace(/_/g, " ")}${off ? ` (${off.replace("GMT", "UTC")})` : ""}`;
  } catch {
    return tz;
  }
}

// ---------------------------------------------------------------------------
// Sections

function ProfileSection() {
  const { profile, setProfile, error } = useProfile();
  const { prefs } = useDashboard();
  const { save, busy } = useSavePrefs();
  const zones = useMemo(zoneList, []);
  const here = deviceZone();
  if (error) return <p className="text-sm text-loss">{error}</p>;
  if (!profile) return <PageSkeleton />;
  return (
    <>
      <DetailsPanel profile={profile} onSaved={setProfile} />
      <Panel title="Time">
        <Row
          icon={Globe}
          title="Time zone"
          about="Used for the trading day (when the daily loss limit resets), the daily summary, the weekly report and new bots' trading hours. Bots you already made keep their own."
        >
          <select
            aria-label="Time zone"
            className={cn(selectClass, "sm:w-72")}
            value={prefs.timezone ?? ""}
            disabled={busy}
            onChange={(e) => save({ timezone: e.target.value || null }, "Time zone saved")}
          >
            <option value="">Each device&apos;s own (here: {zoneLabel(here)})</option>
            {zones.map((z) => (
              <option key={z} value={z}>
                {zoneLabel(z)}
              </option>
            ))}
          </select>
        </Row>
      </Panel>
    </>
  );
}

function SecuritySection() {
  const { profile, setProfile, error } = useProfile();
  const { prefs } = useDashboard();
  const { save, busy } = useSavePrefs();
  if (error) return <p className="text-sm text-loss">{error}</p>;
  if (!profile) return <PageSkeleton />;
  const canEmail = profile.email_enabled && profile.email_verified;
  return (
    <>
      <PasswordPanel profile={profile} onSaved={setProfile} />
      <Panel title="Sign-in alerts">
        <Row
          icon={Mail}
          title="Email me on a new sign-in"
          about="When your account is signed in on a phone or browser it hasn't been signed in on before."
          note={
            canEmail ? undefined : !profile.email_enabled ? "Email isn't set up on binaryTrades yet, so this can't be sent." : "Confirm your email first (Profile) to get these."
          }
        >
          <Toggle label="Email me on a new sign-in" on={prefs.signin_alert} disabled={busy} onChange={(on) => save({ signin_alert: on }, on ? "You'll get an email on new sign-ins" : "Sign-in emails off")} />
        </Row>
      </Panel>
      <section className="space-y-3 rounded-[18px] bg-panel p-4 sm:p-5">
        <SessionsPanel />
      </section>
    </>
  );
}

const LIMIT_FIELDS = [
  { key: "daily_loss_limit", label: "Daily loss limit", unit: "$", icon: Signal, about: "Loss in one trading day, checked separately for real and demo. Bots on those accounts pause until you restart them." },
  { key: "max_drawdown_percent", label: "Max drawdown", unit: "%", icon: Gauge, about: "Fall from the highest equity. On real accounts it turns on the kill switch; on demo it pauses the demo bots." },
  { key: "max_open_trades", label: "Max open trades", unit: "", icon: Layers, about: "Across all bots, real and demo counted separately." },
  { key: "max_trades_per_bot", label: "Max trades per bot", unit: "", icon: BotIcon, about: "1 = a bot holds at most one position at a time." },
  { key: "default_risk_percent", label: "Default risk per trade", unit: "%", icon: ShieldCheck, about: "Used when a bot doesn't set its own. Never more than 5%." },
] as const;
type LimitKey = (typeof LIMIT_FIELDS)[number]["key"];

function RiskSection() {
  const { state, refresh, prefs } = useDashboard();
  const { toast } = useFeedback();
  const { save: savePrefs, busy: prefsBusy } = useSavePrefs();
  const kill = useKillSwitch();
  const settings = state!.settings;
  const [form, setForm] = useState<Record<LimitKey, number>>(() => Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, settings[f.key]])) as Record<LimitKey, number>);
  // Per-account numbers as typed; an empty box means "the limit above".
  type OwnText = Record<string, { daily_loss_limit: string; max_drawdown_percent: string }>;
  const [ownText, setOwnText] = useState<OwnText>(() =>
    Object.fromEntries(
      Object.entries(prefs.account_limits).map(([id, l]) => [id, { daily_loss_limit: String(l.daily_loss_limit), max_drawdown_percent: String(l.max_drawdown_percent) }]),
    ),
  );
  const own: UserPrefs["account_limits"] = Object.fromEntries(
    Object.entries(ownText)
      .filter(([, t]) => t.daily_loss_limit.trim() !== "" || t.max_drawdown_percent.trim() !== "")
      .map(([id, t]) => [
        id,
        {
          daily_loss_limit: t.daily_loss_limit.trim() === "" ? form.daily_loss_limit : Number(t.daily_loss_limit),
          max_drawdown_percent: t.max_drawdown_percent.trim() === "" ? form.max_drawdown_percent : Number(t.max_drawdown_percent),
        },
      ]),
  );
  const [busy, setBusy] = useState(false);
  const dirty = LIMIT_FIELDS.some((f) => form[f.key] !== settings[f.key]);
  const ownDirty = JSON.stringify(own) !== JSON.stringify(prefs.account_limits);

  const saveLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("/api/settings", "PATCH", { ...form, ...(prefs.per_account_limits && ownDirty ? { prefs: { account_limits: own } } : {}) });
      await refresh();
      toast("Risk limits saved", "success");
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const setAcct = (id: string, key: "daily_loss_limit" | "max_drawdown_percent", raw: string) =>
    setOwnText({ ...ownText, [id]: { ...(ownText[id] ?? { daily_loss_limit: "", max_drawdown_percent: "" }), [key]: raw } });

  return (
    <>
      <form onSubmit={saveLimits}>
        <Panel
          title="Limits"
          info={
            <>
              Checked before every order; bots pause when a limit is reached. Today&apos;s numbers against these limits are on the{" "}
              <Link href="/dashboard/risk" className="font-semibold text-profit hover:underline">
                Risk Guard page
              </Link>
              .
            </>
          }
        >
          {LIMIT_FIELDS.map((f) => (
            <Row key={f.key} icon={f.icon} title={f.label} about={f.about}>
              <div className="relative sm:w-36">
                <Input
                  type="number"
                  step="any"
                  min={0}
                  aria-label={f.label}
                  value={Number.isFinite(form[f.key]) ? form[f.key] : ""}
                  onChange={(e) => setForm({ ...form, [f.key]: Number(e.target.value) })}
                  className="h-11 bg-black/30 pr-8 text-right font-mono"
                />
                {f.unit && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">{f.unit}</span>}
              </div>
            </Row>
          ))}
          <Row
            icon={UserRound}
            title="Limits per account"
            about="Give each account its own daily loss and drawdown, instead of one for all real and one for all demo. Reaching one pauses only that account's bots. In the boxes: empty = uses the limit above, 0 = no limit for that account."
          >
            <Toggle
              label="Limits per account"
              on={prefs.per_account_limits}
              disabled={prefsBusy}
              onChange={(on) => savePrefs({ per_account_limits: on }, on ? "Each account now has its own limits" : "Back to one limit for real and one for demo")}
            />
          </Row>
          {prefs.per_account_limits && (
            <div className="mt-3 rounded-xl bg-black/20 p-3">
              {!state!.brokers.length ? (
                <p className="text-sm text-muted-foreground">Connect a broker account first.</p>
              ) : (
                <ul className="divide-y divide-white/[0.06]">
                  {state!.brokers.map((b) => (
                    <li key={b.id} className="grid gap-2 py-3 first:pt-0 sm:grid-cols-[minmax(0,1fr)_9rem_9rem] sm:items-center sm:gap-3">
                      <div className="min-w-0">
                        <AccountName broker={b} className="block truncate font-medium" />
                        <div className="truncate text-xs text-muted-foreground">
                          {brokerKindName(b.kind)} · {money(b.equity, b.currency || "USD")}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-2 sm:contents">
                        {(["daily_loss_limit", "max_drawdown_percent"] as const).map((k) => (
                          <label key={k} className="grid gap-1">
                            <span className="text-[11px] text-muted-foreground">{k === "daily_loss_limit" ? "Daily loss ($)" : "Max drawdown (%)"}</span>
                            <Input
                              type="number"
                              inputMode="decimal"
                              step="any"
                              min={0}
                              value={ownText[b.id]?.[k] ?? ""}
                              placeholder={String(form[k])}
                              onChange={(e) => setAcct(b.id, k, e.target.value)}
                              className="h-11 bg-black/30 text-right font-mono placeholder:opacity-40"
                            />
                          </label>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="mt-4 flex justify-end">
            <Button type="submit" disabled={busy || (!dirty && !ownDirty)} className="h-11 rounded-xl px-5 font-bold">
              {busy ? "Saving…" : "Save limits"}
            </Button>
          </div>
        </Panel>
      </form>
      <Panel title="Kill switch">
        <Row
          icon={Octagon}
          title={kill.on ? "Kill switch is ON" : "Kill switch"}
          note={
            kill.on
              ? "No new trades are placed. Releasing it doesn't restart bots: start each one again from Bots."
              : "Emergency stop: pauses every bot and closes every open position on all your accounts."
          }
        >
          <Button variant={kill.on ? "outline" : "destructive"} onClick={kill.toggle} disabled={kill.busy || !kill.ready} className="h-11 rounded-xl font-bold">
            <Octagon /> {kill.on ? "Release" : "Stop everything"}
          </Button>
        </Row>
      </Panel>
    </>
  );
}

function BotDefaultsSection() {
  const { prefs } = useDashboard();
  const { save, busy } = useSavePrefs();
  const d = prefs.bot_defaults;
  const [risk, setRisk] = useState<RiskValue>(riskValueOf(d));
  const riskDirty = JSON.stringify(riskBody(risk)) !== JSON.stringify({ risk_percent: d.risk_percent, risk_amount: d.risk_amount });
  return (
    <>
      <Panel title="New bots" info="What a new bot starts with. You can still change everything when you create one; bots you already have don't change.">
        <Row icon={Clock} title="Timeframe" about="Candle size new bots trade on.">
          <Pick
            label="Default timeframe"
            value={d.timeframe}
            disabled={busy}
            options={TIMEFRAMES.map((t) => ({ value: t.value, label: t.label }))}
            onChange={(v) => save({ bot_defaults: { timeframe: v } }, "Default timeframe saved")}
          />
        </Row>
        <Row icon={ShieldCheck} title="Risk per trade" about="A share of the account, or a fixed amount. Never more than 5% of the account." className="sm:items-start">
          <div className="grid gap-2 sm:w-72">
            <RiskField value={risk} onChange={setRisk} />
            <Button
              type="button"
              variant="outline"
              disabled={busy || !riskDirty || Boolean(riskError(risk))}
              onClick={() => save({ bot_defaults: riskBody(risk) }, "Default risk saved")}
              className="h-10 rounded-xl"
            >
              Save risk
            </Button>
          </div>
        </Row>
        <Row icon={ShieldAlert} title="Protect profits" about="Move the stop to break-even at +1R, then trail it 1R behind the best price.">
          <Toggle label="Protect profits on new bots" on={d.trail} disabled={busy} onChange={(on) => save({ bot_defaults: { trail: on } })} />
        </Row>
        <Row icon={Timer} title="Start paused" about="New bots wait for you to press Start instead of trading straight away.">
          <Toggle label="New bots start paused" on={d.start_paused} disabled={busy} onChange={(on) => save({ bot_defaults: { start_paused: on } })} />
        </Row>
      </Panel>
      <Panel title="Real money">
        <Row icon={ShieldAlert} title="Confirm real-money orders" about="Ask before a Buy, Sell or Close button on a bot sends an order to a real account.">
          <Toggle label="Confirm real-money orders" on={prefs.confirm_real_orders} disabled={busy} onChange={(on) => save({ confirm_real_orders: on })} />
        </Row>
      </Panel>
    </>
  );
}

function BrokersSection() {
  const { state } = useDashboard();
  const brokers = state!.brokers;
  return (
    <Panel
      title="Connected accounts"
      action={
        <Button asChild variant="outline" className="h-9 rounded-xl">
          <Link href="/dashboard/brokers">Manage brokers</Link>
        </Button>
      }
    >
      {!brokers.length ? (
        <p className="text-sm text-muted-foreground">No accounts yet. Connect Deriv, MT5 or another broker on the Brokers page.</p>
      ) : (
        brokers.map((b) => (
          <Row
            key={b.id}
            icon={PlugZap}
            title={
              <AccountName broker={b} />
            }
            note={`${brokerKindName(b.kind)} · ${money(b.equity, b.currency || "USD")} · ${b.status === "connected" ? `updated ${timeAgo(b.last_sync_at)}` : b.status === "waiting" ? "waiting to connect" : "not answering"}`}
          >
            <span className={cn("text-xs font-semibold", b.status === "connected" ? "text-profit" : b.status === "error" ? "text-loss" : "text-gold")}>
              {b.status === "connected" ? "Connected" : b.status === "error" ? "Problem" : "Waiting"}
            </span>
          </Row>
        ))
      )}
    </Panel>
  );
}

function AlertsSection() {
  const { prefs } = useDashboard();
  const { profile } = useProfile();
  const { save, busy } = useSavePrefs();
  const quiet = prefs.quiet_hours;
  const canEmail = Boolean(profile?.email_enabled && profile?.email_verified);
  return (
    <>
      <NotificationsPanel />
      <Panel title="Email and timing">
        <Row
          icon={Mail}
          title="Also by email"
          about={profile?.email ? `Problems, broker disconnections, the daily summary and the weekly report, also to ${profile.email}. For when your phone is off.` : undefined}
          note={!profile || canEmail ? undefined : !profile.email_enabled ? "Email isn't set up on binaryTrades yet." : "Confirm your email first (Profile)."}
        >
          <Toggle label="Also by email" on={prefs.email_alerts} disabled={busy || !canEmail} onChange={(on) => save({ email_alerts: on }, on ? "Email copies on" : "Email copies off")} />
        </Row>
        <Row icon={Clock} title="Daily summary time" about={`The day's trades, wins and P&L. In ${prefs.timezone ? prefs.timezone.replace(/_/g, " ") : "each device's own time zone"}.`}>
          <Pick label="Daily summary time" value={prefs.summary_hour} options={HOURS} disabled={busy} onChange={(h) => save({ summary_hour: h }, "Summary time saved")} />
        </Row>
        <Row icon={MoonStar} title="Quiet hours" about="No trade or price-alert notifications in these hours. Problems and broker alerts still come through." className="sm:items-start">
          <div className="flex flex-wrap items-center gap-2">
            <Toggle label="Quiet hours" on={Boolean(quiet)} disabled={busy} onChange={(on) => save({ quiet_hours: on ? { from: 22, to: 7 } : null }, on ? "Quiet hours on" : "Quiet hours off")} />
            {quiet && (
              <>
                <Pick label="Quiet from" className="sm:w-28" value={quiet.from} options={HOURS} disabled={busy} onChange={(h) => h !== quiet.to && save({ quiet_hours: { ...quiet, from: h } })} />
                <span className="text-sm text-muted-foreground">to</span>
                <Pick label="Quiet until" className="sm:w-28" value={quiet.to} options={HOURS} disabled={busy} onChange={(h) => h !== quiet.from && save({ quiet_hours: { ...quiet, to: h } })} />
              </>
            )}
          </div>
        </Row>
      </Panel>
    </>
  );
}

function useDevicePrefs(): [DevicePrefs, (p: Partial<DevicePrefs>) => void] {
  const [prefs, setPrefs] = useState<DevicePrefs>(devicePrefs);
  return [prefs, (p) => setPrefs(setDevicePrefs(p))];
}

function AppearanceSection() {
  const { state, prefs } = useDashboard();
  const { save, busy } = useSavePrefs();
  const { toast } = useFeedback();
  const [device, setDevice] = useDevicePrefs();
  const setLocal = (p: Partial<DevicePrefs>, done = "Saved on this device") => {
    setDevice(p);
    toast(done, "success");
  };
  const openOptions = [
    { value: "last", label: "The last one I chose" },
    { value: "real", label: "All real accounts", className: bookClass(false) },
    { value: "demo", label: "All demo accounts", className: bookClass(true) },
    ...state!.brokers.map((b) => ({ value: b.id, label: b.label, className: bookClass(b.is_demo) })),
  ];
  return (
    <>
      <Panel title="Theme" info="On this device. System follows your phone or computer.">
        <ThemeSwitcher className="max-w-md" />
      </Panel>
      <Panel title="Dashboard">
        <Row icon={Layers} title="Open on" about="Which accounts the Overview shows when you arrive.">
          <Pick
            label="Open the dashboard on"
            value={openOptions.some((o) => o.value === prefs.dashboard_open) ? prefs.dashboard_open : "last"}
            options={openOptions}
            disabled={busy}
            onChange={(v) => save({ dashboard_open: v })}
          />
        </Row>
        <Row icon={Signal} title="Amounts on phones" about="Full figures, or amounts of 1,000 and more without cents. On this device.">
          <Pick
            label="Amounts on phones"
            value={device.amounts}
            options={[
              { value: "full", label: "$1,509.60" },
              { value: "rounded", label: "$1,510" },
            ]}
            onChange={(v) => setLocal({ amounts: v })}
          />
        </Row>
      </Panel>
      <Panel title="Data use (this device)">
        <Row
          icon={Wifi}
          title="Data saver"
          about="For mobile data or a weak signal: refresh every 60 s, no animations, and leave running the bots to the server. Bots keep trading as normal."
        >
          <Toggle label="Data saver" on={device.data_saver} onChange={(on) => setLocal({ data_saver: on }, on ? "Data saver on" : "Data saver off")} />
        </Row>
        <Row icon={Timer} title="Refresh open pages" about={device.data_saver ? "Every 60 s while Data saver is on." : "How often an open dashboard checks for new data."}>
          <Pick
            label="Refresh interval"
            value={device.refresh}
            disabled={device.data_saver}
            options={[
              { value: 15, label: "Every 15 s" },
              { value: 30, label: "Every 30 s" },
              { value: 60, label: "Every 60 s" },
            ]}
            onChange={(v) => setLocal({ refresh: v })}
          />
        </Row>
      </Panel>
    </>
  );
}

function PrivacySection() {
  return (
    <>
      <Panel title="Your data">
        <Row icon={Download} title="Download your trades" about="Every trade as a spreadsheet (CSV): opens in Excel, Google Sheets or Numbers.">
          <Button asChild variant="outline" className="h-11 rounded-xl">
            <a href="/api/export/trades" download>
              <Download /> Trades (CSV)
            </a>
          </Button>
        </Row>
        <Row icon={Download} title="Download everything" about="Profile, settings, accounts, bots, trades and the last 90 days of logs, as one file (JSON). Broker keys and passwords are never included.">
          <Button asChild variant="outline" className="h-11 rounded-xl">
            <a href="/api/export/all" download>
              <Download /> All data (JSON)
            </a>
          </Button>
        </Row>
      </Panel>
      <section className="space-y-3 rounded-[18px] bg-panel p-4 sm:p-5">
        <DeletePanel />
      </section>
    </>
  );
}
