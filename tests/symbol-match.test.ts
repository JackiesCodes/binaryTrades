import { describe, expect, it } from "vitest";

import { accountSuffix, genericSymbol, matchSymbol } from "@/lib/trading/symbol-match";

const exnessM = ["EURUSDm", "GBPUSDm", "USDJPYm", "XAUUSDm", "XAGUSDm", "US30m", "USTECm", "BTCUSDm", "USOILm", "AUDUSDm"];
const plain = ["EURUSD", "GBPUSD", "XAUUSD", "XAUUSD.pro", "US30", "NAS100", "GER40"];
const dotR = ["EURUSD.r", "GBPUSD.r", "USDJPY.r", "XAUUSD.r", "GOLD", "DJ30.r"];

describe("matching a market to the broker's own name", () => {
  it("finds the account's ending: Exness m, a .r account, a plain one", () => {
    expect(accountSuffix(exnessM)).toBe("M");
    expect(accountSuffix(dotR)).toBe("R");
    expect(accountSuffix(plain)).toBe("");
  });

  it("XAUUSD → XAUUSDm on an Exness m account (the problem from the gold bot)", () => {
    expect(matchSymbol("XAUUSD", exnessM)).toMatchObject({ symbol: "XAUUSDm", exact: false });
    expect(matchSymbol("frxXAUUSD", exnessM).symbol).toBe("XAUUSDm");
    expect(matchSymbol("xauusd", exnessM).symbol).toBe("XAUUSDm");
  });

  it("keeps a name that is already right, and fixes the other way round", () => {
    expect(matchSymbol("XAUUSDm", exnessM)).toEqual({ symbol: "XAUUSDm", exact: true, candidates: ["XAUUSDm"] });
    expect(matchSymbol("XAUUSDm", plain).symbol).toBe("XAUUSD"); // typed the Exness name on a plain account
  });

  it("knows other names for the same market", () => {
    expect(matchSymbol("GOLD", exnessM).symbol).toBe("XAUUSDm");
    expect(matchSymbol("US30", dotR).symbol).toBe("DJ30.r");
    expect(matchSymbol("NAS100", exnessM).symbol).toBe("USTECm");
    expect(matchSymbol("WTI", exnessM).symbol).toBe("USOILm");
    expect(matchSymbol("XAU_USD", plain).symbol).toBe("XAUUSD");
  });

  it("prefers the account's usual ending over look-alikes", () => {
    expect(matchSymbol("XAUUSD", dotR)).toMatchObject({ symbol: "XAUUSD.r" });
    expect(matchSymbol("XAUUSD", dotR).candidates).toContain("GOLD");
    expect(matchSymbol("XAUUSD", [...plain, "XAUUSDm"]).symbol).toBe("XAUUSD");
  });

  it("says when it isn't listed or it's unclear which one is meant", () => {
    expect(matchSymbol("EURGBP", exnessM)).toEqual({ symbol: null, exact: false, candidates: [] });
    const unclear = matchSymbol("EURUSD", ["EURUSDc", "EURUSDz"]);
    expect(unclear.symbol).toBeNull();
    expect(unclear.candidates.sort()).toEqual(["EURUSDc", "EURUSDz"]);
  });

  it("turns Deriv codes into plain names", () => {
    expect(genericSymbol("frxEURUSD")).toBe("EURUSD");
    expect(genericSymbol("cryBTCUSD")).toBe("BTCUSD");
    expect(genericSymbol(" US30 ")).toBe("US30");
  });
});

import { namesIn } from "@/lib/brokers/api/metarpc";

describe("reading MetaRPC's symbol list", () => {
  it("accepts the shapes its replies come in", () => {
    expect(namesIn(["EURUSDm", "XAUUSDm"])).toEqual(["EURUSDm", "XAUUSDm"]);
    expect(namesIn({ symbols: ["EURUSDm"] })).toEqual(["EURUSDm"]);
    expect(namesIn({ SymbolsList: [{ Name: "XAUUSDm" }, { name: "EURUSDm" }] })).toEqual(["XAUUSDm", "EURUSDm"]);
    expect(namesIn({ symbolInfos: [{ symbolName: "GOLD" }] })).toEqual(["GOLD"]);
    expect(namesIn({ total: 3 })).toEqual([]);
    expect(namesIn(null)).toEqual([]);
  });
});

import { brokerMarketOptions } from "@/lib/trading/symbol-match";
import { DATA_SYMBOLS } from "@/lib/trading/symbols";

describe("the Market list for a broker account", () => {
  it("lists the account's own names, usual markets first, and no Deriv-only markets", () => {
    const opts = brokerMarketOptions(["XAUUSDm", "EURUSDm", "EURGBPm", "USTECm", "BTCUSDm"], DATA_SYMBOLS);
    expect(opts.slice(0, 3).map((o) => [o.value, o.label, o.data])).toEqual([
      ["EURUSDm", "EUR/USD · EURUSDm", "frxEURUSD"],
      ["XAUUSDm", "Gold (XAU/USD) · XAUUSDm", "frxXAUUSD"],
      ["BTCUSDm", "BTC/USD · BTCUSDm", "cryBTCUSD"],
    ]);
    expect(opts.slice(3).map((o) => o.value)).toEqual(["EURGBPm", "USTECm"]);
    expect(opts.some((o) => /Volatility|Boom|Crash|Step/.test(o.label))).toBe(false);
  });

  it("keeps plain labels on a plain account", () => {
    expect(brokerMarketOptions(["EURUSD"], DATA_SYMBOLS)[0]).toMatchObject({ value: "EURUSD", label: "EUR/USD", data: "frxEURUSD" });
  });
});
