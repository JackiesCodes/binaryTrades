import { afterEach, describe, expect, it, vi } from "vitest";

import { looksLikeMetaRpcKey, metarpc, mt5Timeframe } from "@/lib/brokers/api/metarpc";

/** Replies by URL pattern; records every request. */
function mockFetch(routes: Array<[RegExp, (url: string, init: RequestInit) => unknown]>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    const route = routes.find(([re]) => re.test(url));
    if (!route) return new Response(JSON.stringify({ error: { errorMessage: `no route for ${url}` } }), { status: 404 });
    const out = route[1](url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const KEY = "mrpc_live_0123456789abcdef0123";
const c = { key: KEY, terminal_id: "guid-1", host: "mt5.mrpc.pro", server: "Exness-MT5Trial9", login: "5057947" };

describe("MetaRPC", () => {
  it("finds the MT5 terminals on a key on both hosts, skipping stopped and MT4 ones", async () => {
    const calls = mockFetch([
      [/mt5\.mrpc\.pro\/Accounts/, () => ({ data: { accounts: [
        { terminalGuid: "guid-1", platform: "MT5", login: 5057947, server: "Exness-MT5Trial9", state: "Connected", isConnected: true },
        { terminalGuid: "guid-2", platform: "MT5", login: 111, server: "X", state: "Stopped", stoppedUtc: "2026-12-01T00:00:00Z" },
        { terminalGuid: "guid-3", platform: "MT4", login: 222, server: "Y", state: "Connected" },
      ] } })],
      [/mt5-sg\.mrpc\.pro\/Accounts/, () => ({ data: { accounts: [{ terminalId: "guid-4", login: 333, server: "Deriv-Demo", state: "Connected" }] } })],
    ]);
    const found = await metarpc.discover!({ key: KEY });
    expect(found).toEqual([
      { key: KEY, terminal_id: "guid-1", host: "mt5.mrpc.pro", server: "Exness-MT5Trial9", login: "5057947" },
      { key: KEY, terminal_id: "guid-4", host: "mt5-sg.mrpc.pro", server: "Deriv-Demo", login: "333" },
    ]);
    expect(calls[0]!.headers.APIKey).toBe(KEY);
    expect(calls[0]!.headers.id).toBeUndefined();
  });

  it("says what to do when the key has no terminal yet", async () => {
    mockFetch([[/\/Accounts/, () => ({ data: { accounts: [] } })]]);
    await expect(metarpc.discover!({ key: KEY })).rejects.toThrow(/no MT5 terminal running.*Terminals/);
  });

  it("explains a refused key", async () => {
    mockFetch([[/\/Accounts/, () => new Response("{}", { status: 401 })]]);
    await expect(metarpc.discover!({ key: "eyJabc.def.ghi" })).rejects.toThrow(/isn't a MetaRPC API key/);
  });

  it("reads the account and open positions", async () => {
    const calls = mockFetch([
      [/AccountSummary/, () => ({ data: { accountLogin: "5057947", accountBalance: 1000, accountEquity: 1012.5, accountCurrency: "USD", accountTradeMode: "MRPC_ACCOUNT_TRADE_MODE_DEMO" } })],
      [/OpenedOrders/, () => ({ data: { openedOrders: [], positionInfos: [
        { ticket: "9001", identifier: "9001", symbol: "EURUSDm", type: "POSITION_TYPE_SELL", volume: 0.1, priceOpen: 1.1, priceCurrent: 1.099, profit: 10, swap: -0.5, positionCommission: -0.7, stopLoss: 1.105, takeProfit: 0 },
      ] } })],
    ]);
    const s = await metarpc.snapshot(c);
    expect(s.account).toEqual({ login: "5057947", server: "Exness-MT5Trial9", currency: "USD", balance: 1000, equity: 1012.5, is_demo: true });
    expect(s.positions).toEqual([{ ref: "9001", symbol: "EURUSDm", side: "sell", size: 0.1, entry: 1.1, current: 1.099, pnl: 8.8, sl: 1.105, tp: null }]);
    expect(calls[0]!.headers.id).toBe("guid-1");
  });

  it("sizes the order from the risk, sends stop and target, and follows the position's ticket", async () => {
    const calls = mockFetch([
      [/SymbolParamsMany/, () => ({ data: { symbolInfos: [{ name: "EURUSDm", digits: 5, point: 0.00001, tradeTickSize: 0.00001, tradeTickValueLoss: 1, volumeMin: 0.01, volumeStep: 0.01, volumeMax: 200 }] } })],
      [/SymbolInfoTick/, () => ({ data: { bid: 1.1, ask: 1.1001 } })],
      [/OrderSend/, () => ({ data: { returnedCode: 10009, returnedStringCode: "TRADE_RETCODE_DONE", order: "777", deal: "555", price: 1.1001 } })],
      [/OpenedOrders/, () => ({ data: { positionInfos: [{ ticket: "777", identifier: "777", symbol: "EURUSDm", comment: "bt:abcd1234" }] } })],
    ]);
    const res = await metarpc.open(c, { symbol: "EURUSDm", side: "buy", riskMoney: 20, sl: 1.0981, tp: 1.1041, comment: "bt:abcd1234", magic: 42 });
    // $20 ÷ (0.0020 × $100,000 per 1.0 per lot) = 0.10 lots
    expect(res).toEqual({ ref: "777", size: 0.1, entry: 1.1001 });
    const q = new URL(calls.find((x) => x.url.includes("OrderSend"))!.url).searchParams;
    expect(Object.fromEntries(q)).toMatchObject({ symbol: "EURUSDm", operation: "TMT5_ORDER_TYPE_BUY", volume: "0.1", stopLoss: "1.0981", takeProfit: "1.1041", comment: "bt:abcd1234", expertId: "42" });
  });

  it("passes on MT5's reason when an order is refused", async () => {
    mockFetch([
      [/SymbolParamsMany/, () => ({ data: { symbolInfos: [{ name: "EURUSDm", digits: 5, tradeTickSize: 0.00001, tradeTickValueLoss: 1, volumeMin: 0.01, volumeStep: 0.01 }] } })],
      [/SymbolInfoTick/, () => ({ data: { bid: 1.1, ask: 1.1001 } })],
      [/OrderSend/, () => ({ data: { returnedCode: 10018, returnedStringCode: "TRADE_RETCODE_MARKET_CLOSED", returnedCodeDescription: "Market is closed" } })],
    ]);
    await expect(metarpc.open(c, { symbol: "EURUSDm", side: "buy", riskMoney: 20, sl: 1.0981, tp: null, comment: "bt", magic: 1 })).rejects.toThrow("MT5 refused the order: Market is closed");
  });

  it("turns an error reply into words", async () => {
    mockFetch([[/SymbolInfoTick/, () => ({ data: null, error: { errorCode: "SYMBOL_NOT_FOUND", errorMessage: "Symbol not found" } })]]);
    await expect(metarpc.price(c, "NOPE")).rejects.toThrow("MetaRPC: Symbol not found");
  });

  it("reads a closed position's result from the history", async () => {
    mockFetch([[/PositionsHistory/, () => ({ data: { historyPositions: [{ positionTicket: "777", profit: -20, commission: -0.7, swap: 0, fee: 0, closePrice: 1.0981 }] } })]]);
    expect(await metarpc.closedResult(c, { ref: "777", symbol: "EURUSDm", side: "buy", size: 0.1, opened_at: new Date().toISOString() })).toEqual({ pnl: -20.7, exit: 1.0981 });
  });

  it("returns candles oldest first in UTC seconds with MT5 timeframe codes", async () => {
    const calls = mockFetch([[/PriceHistory/, () => ({ data: { bars: [
      { timeUtc: 1798611300, open: 2, high: 3, low: 1, close: 2.5 },
      { timeUtc: 1798610400, open: 1, high: 2, low: 0.5, close: 2 },
    ] } })]]);
    const k = await metarpc.candles(c, "EURUSDm", 900, 2);
    expect(k.map((x) => x.epoch)).toEqual([1798610400, 1798611300]);
    expect(new URL(calls[0]!.url).searchParams.get("timeframe")).toBe("15");
    expect([mt5Timeframe(60), mt5Timeframe(3600), mt5Timeframe(14400), mt5Timeframe(86400)]).toEqual([1, 16385, 16388, 16408]);
  });

  it("suggests the account's own name when the symbol doesn't exist (XAUUSD → XAUUSDm)", async () => {
    mockFetch([
      [/SymbolExist/, () => ({ data: { exists: false } })],
      [/SymbolList/, () => ({ data: { symbols: ["EURUSDm", "XAUUSDm", "XAUEURm", "BTCUSDm"] } })],
    ]);
    await expect(metarpc.candles({ ...c, terminal_id: "guid-x" }, "XAUUSD", 60, 10)).rejects.toThrow("XAUUSD isn't a symbol on this MT5 account. Similar: XAUUSDm");
  });

  it("adds the symbol to Market Watch and waits while MT5 downloads its history", async () => {
    let tries = 0;
    const calls = mockFetch([
      [/SymbolExist/, () => ({ data: { exists: true } })],
      [/SymbolSelect/, () => ({ data: { success: true } })],
      [/PriceHistory/, () =>
        ++tries === 1
          ? { data: null, error: { errorCode: "CommandType_MarketInfoPriceHistory_HistoryNotReady", errorMessage: "History for XAUUSD is still downloading from the broker. Try again in a moment." } }
          : { data: { bars: [{ timeUtc: 1798610400, open: 1, high: 2, low: 0.5, close: 1.5 }] } }],
    ]);
    const k = await metarpc.candles({ ...c, terminal_id: "guid-y" }, "XAUUSD", 60, 1);
    expect(k).toHaveLength(1);
    expect(tries).toBe(2);
    expect(calls.some((x) => x.url.includes("SymbolSelect?symbol=XAUUSD&select=true"))).toBe(true);
  }, 10_000);

  it("recognises MetaRPC keys", () => {
    expect(looksLikeMetaRpcKey(KEY)).toBe(true);
    expect(looksLikeMetaRpcKey("eyJhbGciOiJIUzI1NiJ9.x.y")).toBe(false);
  });
});
