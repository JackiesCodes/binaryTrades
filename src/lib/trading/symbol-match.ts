// Finding a broker's own name for a market: XAUUSD → "XAUUSDm" on Exness, "XAUUSD.r", "GOLD", "XAU_USD" on OANDA…
// Safe for the browser (no server imports).

/** Letters and digits only, upper case: "xau_usd.m" → "XAUUSDM". Deriv codes lose their prefix (frxXAUUSD → XAUUSD). */
export function symbolKey(name: string): string {
  return name
    .replace(/^(frx|cry|OTC_)/, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/** Endings brokers add to one account type's symbols (Exness "m"/"c"/"z", ".r", "-ECN", "pro", "+"…). */
const SUFFIXES = ["MICRO", "MINI", "CASH", "SPOT", "PRO", "ECN", "RAW", "STD", "VIP", "M", "C", "Z", "R", "I", "E", "X", "B", "A", "S"];

/** Markets with several common names: each group is one market. */
const ALIASES: string[][] = [
  ["XAUUSD", "GOLD", "GOLDUSD"],
  ["XAGUSD", "SILVER", "SILVERUSD"],
  ["US30", "DJ30", "WS30", "DOW", "DOWJONES", "USA30", "US30CASH", "DJI30", "YM"],
  ["NAS100", "USTEC", "US100", "NDX100", "NASDAQ", "NAS", "USTECH", "NQ"],
  ["SPX500", "US500", "SP500", "SPX", "USA500", "ES"],
  ["GER40", "DE40", "DAX40", "GER30", "DE30", "DAX", "GERMANY40"],
  ["UK100", "FTSE100", "FTSE", "GB100"],
  ["JP225", "JPN225", "NIKKEI", "NI225", "JAPAN225"],
  ["USOIL", "WTI", "XTIUSD", "USOUSD", "CRUDEOIL", "OILUSD", "CL"],
  ["UKOIL", "BRENT", "XBRUSD", "UKOUSD", "BRENTOIL"],
  ["XNGUSD", "NATGAS", "NGAS", "NG"],
  ["BTCUSD", "BTCUSDT", "XBTUSD", "BITCOIN"],
  ["ETHUSD", "ETHUSDT", "ETHEREUM"],
];
const aliasOf = new Map<string, string[]>();
for (const group of ALIASES) for (const k of group) aliasOf.set(k, group);

/** The forms a name can take once a broker's ending is removed: XAUUSDM → {XAUUSDM, XAUUSD}. */
function cores(name: string): Set<string> {
  const k = symbolKey(name);
  const out = new Set([k]);
  for (const s of SUFFIXES) if (k.length - s.length >= 3 && k.endsWith(s)) out.add(k.slice(0, -s.length));
  return out;
}

/** Every key the market could be listed under, aliases included (GOLD ↔ XAUUSD). */
function keysFor(wanted: string): Set<string> {
  const out = new Set<string>();
  for (const c of cores(wanted)) {
    out.add(c);
    for (const a of aliasOf.get(c) ?? []) out.add(a);
  }
  return out;
}

/** The ending this account puts on symbols, judged from well-known pairs (Exness "m" account → "M"). */
export function accountSuffix(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const base of ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "XAUUSD", "USDCHF", "NZDUSD"]) {
    for (const n of names) {
      const k = symbolKey(n);
      if (k.startsWith(base)) counts.set(k.slice(base.length), (counts.get(k.slice(base.length)) ?? 0) + 1);
    }
  }
  let best = "";
  let most = 0;
  let tie = false;
  for (const [s, n] of counts) {
    if (n > most) [best, most, tie] = [s, n, false];
    else if (n === most) tie = true;
  }
  // Two endings as common as each other (a cent and a standard list): no usual ending.
  return tie ? "" : best;
}

export interface SymbolMatch {
  /** The account's name for the market, or null when it isn't listed or it's unclear which one is meant. */
  symbol: string | null;
  /** The name asked for is listed exactly as typed. */
  exact: boolean;
  /** The account's names that look like this market, best first (up to 8). */
  candidates: string[];
}

/**
 * The account's name for a market: exact if listed, otherwise the listed name that is the same market
 * with the broker's own ending or another common name (XAUUSD → XAUUSDm, GOLD → XAUUSD, frxEURUSD → EURUSD.r).
 * When several fit, the one with this account's usual ending wins; a tie leaves symbol null (ask the user).
 */
export function matchSymbol(wanted: string, names: readonly string[]): SymbolMatch {
  const w = wanted.trim();
  if (!w || !names.length) return { symbol: null, exact: false, candidates: [] };
  if (names.includes(w)) return { symbol: w, exact: true, candidates: [w] };
  const ci = names.filter((n) => n.toUpperCase() === w.toUpperCase());
  if (ci.length === 1) return { symbol: ci[0]!, exact: false, candidates: ci };

  const keys = keysFor(w);
  const wantKey = symbolKey(w);
  const suffix = accountSuffix(names);
  const scored: Array<{ n: string; score: number }> = [];
  for (const n of names) {
    const c = cores(n);
    if (![...c].some((k) => keys.has(k))) continue;
    const k = symbolKey(n);
    let score = 0;
    if (k === wantKey) score += 100; // same letters, other punctuation (XAU_USD vs XAUUSD)
    if (cores(w).has(k) || c.has(wantKey)) score += 50; // the same name with or without an ending
    if (suffix && k.endsWith(suffix) && [...keys].some((x) => k === x + suffix)) score += 30; // this account's usual ending
    if (!suffix && [...keys].includes(k)) score += 30; // plain account: the plain name
    score -= k.length / 100; // then the shorter name
    scored.push({ n, score });
  }
  scored.sort((a, b) => b.score - a.score || a.n.localeCompare(b.n));
  const candidates = scored.slice(0, 8).map((s) => s.n);
  const top = scored[0];
  const clear = top && (scored.length === 1 || top.score - scored[1]!.score >= 10);
  return { symbol: clear ? top.n : null, exact: false, candidates };
}

/** A plain market name to look for from a Deriv code or the user's text: frxXAUUSD → XAUUSD. */
export function genericSymbol(dataSymbolOrName: string): string {
  const m = /^(frx|cry)(.+)$/.exec(dataSymbolOrName);
  return m ? m[2]! : dataSymbolOrName.trim();
}

/** One choice in a Market list: a broker symbol (or a Deriv code), with the Deriv market it matches, if any. */
export interface MarketOption {
  value: string;
  label: string;
  group: string;
  /** The Deriv market with the same prices (frxXAUUSD for XAUUSDm), or null when Deriv doesn't have it. */
  data: string | null;
}

export const OTHER_MARKETS = "More on this account";

/**
 * The Market list for a broker account: binaryTrades' usual markets under the account's own names first
 * (Gold (XAU/USD) · XAUUSDm), then every other symbol the account has. Deriv-only markets (Volatility,
 * Boom & Crash…) appear only if the account itself lists them.
 */
export function brokerMarketOptions(names: readonly string[], known: ReadonlyArray<{ value: string; label: string; group: string }>): MarketOption[] {
  const used = new Set<string>();
  const out: MarketOption[] = [];
  for (const d of known) {
    if (!/^(frx|cry)/.test(d.value)) continue;
    const s = matchSymbol(genericSymbol(d.value), names).symbol;
    if (!s || used.has(s)) continue;
    used.add(s);
    out.push({ value: s, label: symbolKey(s) === genericSymbol(d.value) ? d.label : `${d.label} · ${s}`, group: d.group, data: d.value });
  }
  const rest = names.filter((n) => !used.has(n)).sort((a, b) => a.localeCompare(b));
  for (const n of rest) out.push({ value: n, label: n, group: OTHER_MARKETS, data: null });
  return out;
}
