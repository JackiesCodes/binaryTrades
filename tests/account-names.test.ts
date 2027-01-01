import { describe, expect, it } from "vitest";

import { accountName, baseName, brandOf, isOldAutoName } from "@/lib/trading/account-names";

const mt5 = (server: string, login = "492123043", is_demo = true) => ({ kind: "metarpc", server, login, is_demo });

describe("account names", () => {
  it("takes the broker from the MT5 server", () => {
    expect(brandOf(mt5("Exness-MT5Trial8"))).toBe("Exness");
    expect(brandOf(mt5("Deriv-Demo"))).toBe("Deriv");
    expect(brandOf(mt5("DerivSVG-Server-02"))).toBe("Deriv");
    expect(brandOf(mt5("ICMarketsSC-Demo"))).toBe("IC Markets");
    expect(brandOf(mt5("Tradeview-Demo"))).toBe("Tradeview");
    expect(brandOf(mt5("Demo-Server"))).toBeNull();
    expect(brandOf(mt5(""))).toBeNull();
    expect(brandOf({ kind: "deriv", server: null })).toBe("Deriv");
    expect(brandOf({ kind: "ctrader", server: "Pepperstone demo" })).toBe("Pepperstone");
  });

  it("says MT5 only where Deriv has two kinds of account", () => {
    expect(baseName(mt5("Deriv-Demo"))).toBe("Deriv MT5");
    expect(baseName(mt5("Exness-MT5Trial8"))).toBe("Exness");
    expect(baseName({ kind: "deriv", server: null })).toBe("Deriv");
  });

  it("adds the login's last digits only when the name is taken in the same book", () => {
    const others = [{ id: "a", label: "Exness", is_demo: true }];
    expect(accountName(mt5("Exness-MT5Trial8", "203047347"), others)).toBe("Exness 7347");
    expect(accountName(mt5("Exness-MT5Real", "203047347", false), others)).toBe("Exness");
    expect(accountName({ ...mt5("Exness-MT5Trial8"), id: "a" }, others)).toBe("Exness");
    expect(accountName(mt5("Demo-Server"), others)).toBeNull();
  });

  it("recognises only the old automatic names", () => {
    expect(isOldAutoName("MetaTrader 5 (MetaRPC) Demo 492123043")).toBe(true);
    expect(isOldAutoName("Deriv Demo DOT92728223")).toBe(true);
    expect(isOldAutoName("Deriv Real CR123456")).toBe(true);
    expect(isOldAutoName("My Exness")).toBe(false);
    expect(isOldAutoName("Exness demo")).toBe(false);
  });
});
