"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";

import { Input } from "@/components/ui/input";
import { bookClass, selectClass } from "@/components/app/widgets";
import { api, brokerOptionLabel } from "@/lib/client";
import { DATA_SYMBOLS } from "@/lib/trading/symbols";
import { brokerMarketOptions, matchSymbol, type MarketOption } from "@/lib/trading/symbol-match";
import { cn } from "@/lib/utils";

interface Listing {
  supported: boolean;
  names: string[];
  error?: string;
}

// One download per account per visit: the names rarely change.
const listings = new Map<string, Promise<Listing>>();
export function listingFor(brokerId: string): Promise<Listing> {
  let p = listings.get(brokerId);
  if (!p) {
    p = api<Listing>(`/api/brokers/${brokerId}/symbols`).catch((e: Error) => ({ supported: true, names: [], error: e.message }));
    listings.set(brokerId, p);
    p.then((l) => l.error && listings.delete(brokerId)); // try again next time after a failure
  }
  return p;
}

/**
 * The broker symbol box for bots: loads the account's own market names, fills in the right one for the
 * chosen market (XAUUSD → XAUUSDm on an Exness "m" account) until the user types their own, and says
 * whether what's typed is on the account, offering the account's name when it isn't.
 */
export function BrokerSymbolInput({
  brokerId,
  value,
  onChange,
  suggested,
  placeholder,
  hint,
}: {
  brokerId: string | undefined;
  value: string;
  /** auto: filled in by the account's list (not typed). */
  onChange: (symbol: string, auto: boolean) => void;
  /** The plain name of the chosen market (XAUUSD), used while the user hasn't typed their own. */
  suggested?: string;
  placeholder?: string;
  /** Shown when the account can't list its names. */
  hint?: string;
}) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(false);
  const edited = useRef(false);
  const listId = useId();

  useEffect(() => {
    setListing(null);
    if (!brokerId) return;
    let alive = true;
    setLoading(true);
    listingFor(brokerId).then((l) => {
      if (!alive) return;
      setListing(l);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [brokerId]);

  const names = useMemo(() => listing?.names ?? [], [listing]);
  const match = useMemo(() => (value.trim() && names.length ? matchSymbol(value, names) : null), [value, names]);

  // Until the user types their own, follow the chosen market with the account's name for it.
  useEffect(() => {
    if (edited.current || !suggested) return;
    const own = names.length ? matchSymbol(suggested, names).symbol : null;
    const next = own ?? suggested;
    if (next !== value) onChange(next, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggested, names]);

  const use = (s: string) => onChange(s, false);
  let note: React.ReactNode = hint;
  let tone = "text-muted-foreground";
  if (loading) note = (
    <span className="inline-flex items-center gap-1.5">
      <Loader2 className="h-3 w-3 animate-spin" /> Looking up this account&apos;s markets…
    </span>
  );
  else if (listing?.error) note = `Couldn't load this account's markets (${listing.error}). Type the name as in your Market Watch.`;
  else if (match?.exact) {
    tone = "text-profit";
    note = (
      <span className="inline-flex items-center gap-1">
        <Check className="h-3.5 w-3.5" /> {value} is on this account
      </span>
    );
  } else if (match?.symbol) {
    tone = "text-amber-300";
    note = (
      <>
        On this account it&apos;s called{" "}
        <button type="button" onClick={() => use(match.symbol!)} className="rounded-md bg-profit/15 px-1.5 py-0.5 font-mono font-semibold text-profit">
          {match.symbol}
        </button>{" "}
        — saving uses that name.
      </>
    );
  } else if (match && match.candidates.length) {
    tone = "text-amber-300";
    note = (
      <>
        Which one?{" "}
        {match.candidates.slice(0, 5).map((c) => (
          <button key={c} type="button" onClick={() => use(c)} className="mr-1 rounded-md bg-white/[0.08] px-1.5 py-0.5 font-mono text-ivory">
            {c}
          </button>
        ))}
      </>
    );
  } else if (match && names.length) {
    tone = "text-loss";
    note = `${value} isn't on this account. Start typing to see its markets.`;
  }

  return (
    <div className="grid gap-1.5">
      <Input
        value={value}
        list={names.length ? listId : undefined}
        placeholder={placeholder}
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => {
          edited.current = true;
          onChange(e.target.value, false);
        }}
      />
      {names.length > 0 && (
        <datalist id={listId}>
          {names.slice(0, 1500).map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      )}
      {note && <p className={cn("text-xs leading-relaxed", tone)}>{note}</p>}
    </div>
  );
}

const DERIV_OPTIONS: MarketOption[] = DATA_SYMBOLS.map((d) => ({ value: d.value, label: d.label, group: d.group, data: d.value }));

/**
 * The markets to offer for an account: its own symbols for brokers that can list them (XAUUSDm on Exness,
 * no Volatility indices), Deriv's markets for Deriv accounts, MT5 through the bridge EA, or no account.
 */
export function useMarkets(broker: { id: string; kind: string } | undefined): { options: MarketOption[]; fromBroker: boolean; loading: boolean; error?: string } {
  const own = Boolean(broker && broker.kind !== "deriv");
  const [listing, setListing] = useState<{ id: string; l: Listing } | null>(null);
  useEffect(() => {
    if (!own || !broker) return;
    let alive = true;
    listingFor(broker.id).then((l) => alive && setListing({ id: broker.id, l }));
    return () => {
      alive = false;
    };
  }, [own, broker?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    if (!own || !broker) return { options: DERIV_OPTIONS, fromBroker: false, loading: false };
    const l = listing?.id === broker.id ? listing.l : null;
    if (!l) return { options: DERIV_OPTIONS, fromBroker: false, loading: true };
    if (!l.names.length) return { options: DERIV_OPTIONS, fromBroker: false, loading: false, error: l.error };
    return { options: brokerMarketOptions(l.names, DATA_SYMBOLS), fromBroker: true, loading: false };
  }, [own, broker, listing]);
}

/** The option to pick in a new list for the market chosen before (EUR/USD stays EUR/USD, under the account's name). */
export function carryMarket(value: string, before: MarketOption | undefined, options: MarketOption[]): string {
  if (options.some((o) => o.value === value)) return value;
  const data = before?.data ?? (DATA_SYMBOLS.some((d) => d.value === value) ? value : null);
  return (data && options.find((o) => o.data === data)?.value) ?? options[0]?.value ?? value;
}

/** A Market select grouped as the options say (Forex, Commodities… then "More on this account"). */
export function MarketSelect({ value, options, onChange, className }: { value: string; options: MarketOption[]; onChange: (v: string) => void; className?: string }) {
  const groups = useMemo(() => {
    const m = new Map<string, MarketOption[]>();
    for (const o of options) m.set(o.group, [...(m.get(o.group) ?? []), o]);
    return [...m];
  }, [options]);
  const missing = value && !options.some((o) => o.value === value);
  return (
    <select className={className} value={value} onChange={(e) => onChange(e.target.value)}>
      {missing && <option value={value}>{value}</option>}
      {groups.map(([g, list]) => (
        <optgroup key={g} label={g}>
          {list.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** Pick the account whose markets and prices to use. */
export function AccountSelect({ brokers, value, onChange }: { brokers: Array<{ id: string; label: string; kind: string; is_demo: boolean }>; value: string; onChange: (id: string) => void }) {
  return (
    <select className={cn(selectClass, bookClass(brokers.find((b) => b.id === value)?.is_demo))} value={value} onChange={(e) => onChange(e.target.value)}>
      {!brokers.some((b) => b.id === value) && <option value="" className="text-ivory">Deriv market data (no account)</option>}
      {brokers.map((b) => (
        <option key={b.id} value={b.id} className={bookClass(b.is_demo)}>
          {brokerOptionLabel(b)}
        </option>
      ))}
    </select>
  );
}
