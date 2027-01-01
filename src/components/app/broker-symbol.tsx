"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Loader2 } from "lucide-react";

import { Input } from "@/components/ui/input";
import { api } from "@/lib/client";
import { matchSymbol } from "@/lib/trading/symbol-match";
import { cn } from "@/lib/utils";

interface Listing {
  supported: boolean;
  names: string[];
  error?: string;
}

// One download per account per visit: the names rarely change.
const listings = new Map<string, Promise<Listing>>();
function listingFor(brokerId: string): Promise<Listing> {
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
