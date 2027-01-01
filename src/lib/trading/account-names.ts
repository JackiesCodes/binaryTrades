/**
 * Short account names: the broker's own name ("Exness", "Deriv MT5") instead of
 * "MetaTrader 5 (MetaRPC) Demo 492123043". Demo or real is shown by colour, the platform and login
 * on the line under the name, so the name itself stays short. A number is added only when two
 * accounts of the same kind (demo or real) would otherwise share a name.
 */

type Named = { id?: string; kind: string; server: string | null; login: string | null; is_demo: boolean; label?: string };

/** Brokers recognised in an MT5 server name ("Exness-MT5Trial8") or a company name. */
const BRANDS: [RegExp, string][] = [
  [/exness/i, "Exness"],
  [/deriv/i, "Deriv"],
  [/ic ?markets/i, "IC Markets"],
  [/pepperstone/i, "Pepperstone"],
  [/fxpro/i, "FxPro"],
  [/fusion/i, "Fusion Markets"],
  [/tickmill/i, "Tickmill"],
  [/roboforex/i, "RoboForex"],
  [/alpari/i, "Alpari"],
  [/octa/i, "Octa"],
  [/\bfbs/i, "FBS"],
  [/\bxm(global|trading)?\b|^xm/i, "XM"],
  [/hfm|hotforex|hfmarkets/i, "HFM"],
  [/ftmo/i, "FTMO"],
  [/fundednext/i, "FundedNext"],
  [/the ?5ers/i, "The5ers"],
  [/vantage/i, "Vantage"],
  [/fxtm|forextime/i, "FXTM"],
  [/axi(trader)?\b/i, "Axi"],
  [/think ?markets/i, "ThinkMarkets"],
  [/blackbull/i, "BlackBull"],
  [/eightcap/i, "Eightcap"],
  [/admiral/i, "Admirals"],
  [/oanda/i, "OANDA"],
  [/metaquotes/i, "MetaQuotes"],
];

/** Kinds whose accounts are MetaTrader 5 accounts. */
const MT5_KINDS = new Set(["mt5", "metarpc", "metaapi"]);

const FIXED: Record<string, string> = { deriv: "Deriv", oanda: "OANDA", binance: "Binance", bybit: "Bybit" };

/** The broker behind an account, or null when it can't be told from what the account reports. */
export function brandOf(a: Pick<Named, "kind" | "server">): string | null {
  if (FIXED[a.kind]) return FIXED[a.kind]!;
  const server = (a.server ?? "").trim();
  for (const [re, name] of BRANDS) if (re.test(server)) return name;
  if (a.kind === "ctrader" || a.kind === "tradelocker") {
    // cTrader reports "<broker> demo"; TradeLocker the server's name.
    const first = server.replace(/\s+(demo|live)$/i, "").trim();
    return first && !/^(ctrader|tradelocker)$/i.test(first) ? first.slice(0, 24) : null;
  }
  // An MT5 server is "<Broker>-<something>" ("Tradeview-Demo"): the part before the dash.
  const m = server.match(/^([A-Za-z][A-Za-z0-9 .&]{1,22}?)(?:[- ](?:MT5|Demo|Live|Real|Trial|Server|Pro|\d)|$)/i);
  const name = m?.[1]?.replace(/(SVG|BVI|SC|LLC|Ltd|Limited|Inc)$/i, "").trim();
  return name && !/^(demo|live|real|server|mt5|metatrader)$/i.test(name) ? name : null;
}

/** The short name before any number: "Exness", "Deriv MT5" (Deriv also has its own, non-MT5 connection). */
export function baseName(a: Pick<Named, "kind" | "server">): string | null {
  const brand = brandOf(a);
  if (!brand) return null;
  return MT5_KINDS.has(a.kind) && brand === "Deriv" ? "Deriv MT5" : brand;
}

/**
 * A name for a new account that no other account of the same kind (demo or real) has: "Exness", then
 * "Exness 7347" (the login's last digits) for a second one. Null when the broker can't be told.
 */
export function accountName(a: Named, others: Pick<Named, "label" | "is_demo" | "id">[]): string | null {
  const base = baseName(a);
  if (!base) return null;
  const taken = new Set(others.filter((o) => o.is_demo === a.is_demo && o.id !== a.id).map((o) => (o.label ?? "").toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  const digits = (a.login ?? "").replace(/\D/g, "").slice(-4) || (a.login ?? "").slice(-4);
  const withLogin = digits ? `${base} ${digits}` : base;
  if (!taken.has(withLogin.toLowerCase())) return withLogin;
  for (let n = 2; n < 100; n++) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
  return withLogin;
}

/** The long names binaryTrades gave accounts before ("MetaTrader 5 (MetaRPC) Demo 492123043", "Deriv Demo CR123"). */
const OLD_AUTO = /^(MetaTrader 5 \((MetaRPC|MetaApi)\)|cTrader|OANDA|TradeLocker|Binance futures|Binance|Bybit|Deriv) (Demo|Real) \S+$/;
export const isOldAutoName = (label: string): boolean => OLD_AUTO.test(label.trim());
