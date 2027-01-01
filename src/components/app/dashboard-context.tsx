"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { markDashboardShown } from "@/components/perf-reporter";
import { api, CACHE_KEY } from "@/lib/client";
import { DEVICE_EVENT, devicePrefs, pollMs } from "@/lib/device-prefs";
import { DEFAULT_PREFS, prefsOf, type UserPrefs } from "@/lib/prefs";
import { scopeOf, type Scope } from "@/lib/scope";
import type { DashboardState, PublicBroker } from "@/lib/trading/state";
import type { Book } from "@/lib/trading/types";

interface DashboardContextValue {
  state: DashboardState | null;
  error: string | null;
  refresh: () => Promise<void>;
  /** Which accounts the overview shows: real-money or demo. */
  view: Book;
  setView: (book: Book) => void;
  /** One account in focus (its id), or null for every account of `view`. */
  account: string | null;
  setAccount: (id: string | null) => void;
  /** The accounts on screen now: the whole book or the one in focus. */
  scope: Scope<PublicBroker> | null;
  lastTick: string | null;
  /** When the server last answered (a fresh state or "unchanged"), as epoch ms. */
  updatedAt: number | null;
  /** Failed refreshes in a row; 0 when the last one worked. */
  failures: number;
  /** The browser's own view of the network. */
  online: boolean;
  /** The user's choices from Settings (defaults until the first data arrives). */
  prefs: UserPrefs;
}

const DashboardContext = createContext<DashboardContextValue | null>(null);

const SCOPE_KEY = "bt:scope";

// The engine updates once a minute; your own actions refresh straight away. Every 15 s (or what
// Settings → Appearance & data says for this device) keeps the screen current without a request
// every few seconds from every open dashboard.
const TICK_MS = 60_000;

/** The last dashboard data, kept on this device so the next visit opens instantly (cleared on sign-out). */
function saveCachedState(state: DashboardState) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(state));
  } catch {
    // storage full or blocked: the dashboard just loads normally
  }
}

function loadCachedState(): DashboardState | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw) as DashboardState;
    return isDashboardState(state) ? state : null;
  } catch {
    return null;
  }
}

export function DashboardProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<DashboardState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setViewState] = useState<Book>("real");
  const [account, setAccountState] = useState<string | null>(null);
  const [lastTick, setLastTick] = useState<string | null>(null);
  const viewChosen = useRef(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [failures, setFailures] = useState(0);
  const [online, setOnline] = useState(true);

  const etag = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      // Send the fingerprint of what's on screen: an unchanged state comes back as an empty 304.
      // Never wait forever on a weak connection: give up after 20s and try again on the next poll.
      const res = await fetch("/api/state", {
        cache: "no-store",
        headers: etag.current ? { "if-none-match": etag.current } : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 304) {
        setError(null);
        setFailures(0);
        setUpdatedAt(Date.now());
        return;
      }
      if (!res.ok) {
        await api("/api/state"); // same handling as everywhere else (sign-in again, error message)
        throw new Error(`HTTP ${res.status}`);
      }
      let next: DashboardState;
      try {
        next = JSON.parse(await res.text()) as DashboardState;
      } catch {
        throw new Error("Couldn't read the dashboard data (connection?)");
      }
      // Only a complete answer replaces what's on screen; anything else keeps the last good state.
      if (!isDashboardState(next)) throw new Error("Incomplete dashboard data");
      etag.current = res.headers.get("etag");
      saveCachedState(next);
      setState(next);
      markDashboardShown();
      setError(null);
      setFailures(0);
      setUpdatedAt(Date.now());
      // Until you pick, show real accounts — or demo when demo accounts are all you have.
      if (!viewChosen.current) {
        const hasReal = next.brokers.some((b) => !b.is_demo);
        setViewState(hasReal || !next.brokers.length ? "real" : "demo");
      }
    } catch (e) {
      const err = e as Error;
      setError(err.name === "TimeoutError" || err.name === "AbortError" ? "The connection is slow — still trying…" : err.message);
      setFailures((n) => n + 1);
    }
  }, []);

  const remember = (book: Book, id: string | null) => {
    try {
      localStorage.setItem(SCOPE_KEY, JSON.stringify({ book, account: id }));
    } catch {
      // not kept: fine
    }
  };
  const setView = useCallback((book: Book) => {
    viewChosen.current = true;
    setViewState(book);
    setAccountState(null);
    remember(book, null);
  }, []);
  const setAccount = useCallback(
    (id: string | null) => {
      viewChosen.current = true;
      setAccountState(id);
      const b = id ? state?.brokers.find((x) => x.id === id) : null;
      const book: Book = b ? (b.is_demo ? "demo" : "real") : view;
      setViewState(book);
      remember(book, id);
    },
    [state, view],
  );
  // An account that was removed falls back to its whole book.
  useEffect(() => {
    if (account && state && !state.brokers.some((b) => b.id === account)) setAccountState(null);
  }, [account, state]);
  const scope = useMemo(() => (state ? scopeOf(state.brokers, view, account) : null), [state, view, account]);
  const prefs = useMemo(() => (state ? prefsOf(state.settings.prefs) : DEFAULT_PREFS), [state]);

  // Settings → "Open on": all demo, all real or one account, instead of the last choice (once per visit).
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !state) return;
    opened.current = true;
    const open = prefsOf(state.settings.prefs).dashboard_open;
    if (open === "real" || open === "demo") {
      viewChosen.current = true;
      setViewState(open);
      setAccountState(null);
    } else if (open !== "last") {
      const b = state.brokers.find((x) => x.id === open);
      if (b) {
        viewChosen.current = true;
        setViewState(b.is_demo ? "demo" : "real");
        setAccountState(b.id);
      }
    }
  }, [state]);

  // Opening the site shows the last data from this device straight away, then updates it.
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SCOPE_KEY) ?? "null") as { book?: Book; account?: string | null } | null;
      if (saved?.book === "real" || saved?.book === "demo") {
        viewChosen.current = true;
        setViewState(saved.book);
        setAccountState(typeof saved.account === "string" ? saved.account : null);
      }
    } catch {
      // nothing saved
    }
    const cached = loadCachedState();
    if (cached) {
      setState((current) => current ?? cached);
      markDashboardShown();
    }
  }, []);

  useEffect(() => {
    // Only while the page is on screen: a hidden tab or a phone in a pocket doesn't poll
    // (bots keep running through the server's own every-minute job).
    const visible = () => document.visibilityState === "visible";
    void refresh();
    let poll = setInterval(() => visible() && refresh(), pollMs());
    const onDevice = () => {
      clearInterval(poll);
      poll = setInterval(() => visible() && refresh(), pollMs());
    };
    window.addEventListener(DEVICE_EVENT, onDevice);

    // While the dashboard is open it also drives the bot runner. For 24/7
    // operation point a scheduler at /api/cron/tick (see README).
    const tick = async () => {
      // Data saver: the server's own every-minute job runs the bots; this device only watches.
      if (devicePrefs().data_saver) return;
      try {
        const report = await api<{ at: string }>("/api/engine/tick", "POST");
        setLastTick(report.at);
        void refresh();
      } catch {
        // Surfaced via logs/broker status instead.
      }
    };
    void tick();
    const tickTimer = setInterval(() => visible() && tick(), TICK_MS);
    // Coming back to the page: catch up straight away.
    const onVisible = () => visible() && refresh();
    document.addEventListener("visibilitychange", onVisible);
    // Phones drop and regain the network often: say so, and catch up the moment it's back.
    setOnline(navigator.onLine);
    const onOnline = () => {
      setOnline(true);
      void refresh();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener(DEVICE_EVENT, onDevice);
      clearInterval(poll);
      clearInterval(tickTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  return (
    <DashboardContext.Provider value={{ state, error, refresh, view, setView, account, setAccount, scope, lastTick, updatedAt, failures, online, prefs }}>
      {children}
    </DashboardContext.Provider>
  );
}

export function useDashboard(): DashboardContextValue {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error("useDashboard must be used inside DashboardProvider");
  return ctx;
}

/**
 * The accounts a form may offer: the one account picked in the top bar, or every account in the chosen
 * group (All real / All demo). `keep` is an account that must stay listed anyway, e.g. the one a bot
 * being edited already trades on.
 */
export function useScopedBrokers(keep?: string | null): PublicBroker[] {
  const { state, scope } = useDashboard();
  return useMemo(() => {
    const list = scope?.accounts ?? [];
    const extra = keep && !list.some((b) => b.id === keep) ? state?.brokers.find((b) => b.id === keep) : undefined;
    return extra ? [...list, extra] : list;
  }, [state, scope, keep]);
}

function isDashboardState(x: unknown): x is DashboardState {
  const s = x as Partial<DashboardState> | null;
  return Boolean(
    s &&
      typeof s === "object" &&
      s.settings &&
      typeof s.settings === "object" &&
      Array.isArray(s.brokers) &&
      Array.isArray(s.bots) &&
      Array.isArray(s.open_trades) &&
      Array.isArray(s.closed_trades) &&
      Array.isArray(s.logs) &&
      s.kpis &&
      s.meta,
  );
}
