import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { binance } from "@/lib/brokers/api/binance";
import { bybit } from "@/lib/brokers/api/bybit";
import { ctrader } from "@/lib/brokers/api/ctrader";
import { metaapi } from "@/lib/brokers/api/metaapi";
import { oanda } from "@/lib/brokers/api/oanda";
import { tradelocker } from "@/lib/brokers/api/tradelocker";

/** Replies by URL pattern; records every request. */
function mockFetch(routes: Array<[RegExp, (url: string, init: RequestInit) => unknown]>) {
  const calls: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (() => { try { return JSON.parse(init.body as string); } catch { return init.body; } })() : undefined;
    calls.push({ url, method: init.method ?? "GET", body, headers: (init.headers ?? {}) as Record<string, string> });
    const route = routes.find(([re]) => re.test(`${init.method ?? "GET"} ${url}`));
    if (!route) return new Response(JSON.stringify({ message: `no route for ${url}` }), { status: 404 });
    const out = route[1](url, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OANDA", () => {
  const c = { token: "tok", account_id: "101-004-1-001", env: "practice" };

  it("sizes units from the risk with OANDA's own currency conversion and attaches stop and target", async () => {
    const calls = mockFetch([
      [/instruments\?instruments=USD_JPY/, () => ({ instruments: [{ name: "USD_JPY", displayPrecision: 3, tradeUnitsPrecision: 0, minimumTradeSize: "1" }] })],
      [/\/summary/, () => ({ account: { id: c.account_id, currency: "USD", balance: "1000", NAV: "1000" } })],
      [/\/pricing/, () => ({ prices: [{ instrument: "USD_JPY", bids: [{ price: "150.000" }], asks: [{ price: "150.020" }] }], homeConversions: [{ currency: "JPY", accountLoss: "0.0066667" }] })],
      [/POST .*\/orders/, () => ({ orderFillTransaction: { price: "150.020", tradeOpened: { tradeID: "77", units: "6666", price: "150.020" } } })],
    ]);
    const res = await oanda.open(c, { symbol: "USD_JPY", side: "buy", riskMoney: 20, sl: 149.72, tp: 150.62, comment: "bt:abcd1234", magic: 1 });
    expect(res).toEqual({ ref: "77", size: 6666, entry: 150.02 });
    const order = calls.find((x) => x.method === "POST")!;
    expect(order.url).toBe("https://api-fxpractice.oanda.com/v3/accounts/101-004-1-001/orders");
    expect(order.headers.Authorization).toBe("Bearer tok");
    // $20 ÷ (0.30 yen × $0.0066667 per yen) = 10,000 → rounded down to whole units.
    expect(order.body).toMatchObject({ order: { type: "MARKET", instrument: "USD_JPY", units: "9999", stopLossOnFill: { price: "149.720" }, takeProfitOnFill: { price: "150.620" } } });
  });

  it("explains a cancelled order in words", async () => {
    mockFetch([
      [/instruments\?/, () => ({ instruments: [{ name: "EUR_USD", displayPrecision: 5, tradeUnitsPrecision: 0, minimumTradeSize: "1" }] })],
      [/\/summary/, () => ({ account: { id: "x", currency: "USD", balance: "1000" } })],
      [/\/pricing/, () => ({ prices: [{ instrument: "EUR_USD", bids: [{ price: "1.10000" }], asks: [{ price: "1.10010" }] }], homeConversions: [{ currency: "USD", accountLoss: "1" }] })],
      [/POST .*\/orders/, () => ({ orderCancelTransaction: { reason: "STOP_LOSS_ON_FILL_LOSS" } })],
    ]);
    await expect(oanda.open(c, { symbol: "EUR_USD", side: "buy", riskMoney: 10, sl: 1.101, tp: null, comment: "bt", magic: 1 })).rejects.toThrow("stop loss on fill loss");
  });

  it("reads a closed trade's result from the trade itself", async () => {
    mockFetch([[/\/trades\/77$/, () => ({ trade: { state: "CLOSED", realizedPL: "-19.80", financing: "-0.12", averageClosePrice: "149.720" } })]]);
    expect(await oanda.closedResult(c, { ref: "77", symbol: "USD_JPY", side: "buy", size: 1, opened_at: new Date().toISOString() })).toEqual({ pnl: -19.92, exit: 149.72 });
  });
});

describe("Bybit", () => {
  const c = { key: "KEY", secret: "SECRET", env: "demo" };

  it("signs requests the way Bybit v5 checks them and sends coins sized from the risk", async () => {
    const calls = mockFetch([
      [/instruments-info/, () => ({ retCode: 0, result: { list: [{ lotSizeFilter: { qtyStep: "0.001", minOrderQty: "0.001" }, priceFilter: { tickSize: "0.10" }, quoteCoin: "USDT" }] } })],
      [/tickers/, () => ({ retCode: 0, result: { list: [{ bid1Price: "60000", ask1Price: "60000.5" }] } })],
      [/POST .*order\/create/, () => ({ retCode: 0, result: { orderId: "o1" } })],
      [/order\/realtime/, () => ({ retCode: 0, result: { list: [{ avgPrice: "60001" }] } })],
    ]);
    const res = await bybit.open(c, { symbol: "BTCUSDT", side: "buy", riskMoney: 20, sl: 59500.5, tp: 61000.55, comment: "bt:abcd1234", magic: 1 });
    expect(res).toEqual({ ref: "BTCUSDT", size: 0.04, entry: 60001 });
    const order = calls.find((x) => x.method === "POST")!;
    expect(order.url).toBe("https://api-demo.bybit.com/v5/order/create");
    expect(order.body).toMatchObject({ category: "linear", side: "Buy", orderType: "Market", qty: "0.04", stopLoss: "59500.5", takeProfit: "61000.6", positionIdx: 0 });
    const h = order.headers;
    const expected = createHmac("sha256", "SECRET").update(h["X-BAPI-TIMESTAMP"]! + "KEY" + h["X-BAPI-RECV-WINDOW"]! + JSON.stringify(order.body)).digest("hex");
    expect(h["X-BAPI-SIGN"]).toBe(expected);
  });

  it("turns Bybit's error codes into errors", async () => {
    mockFetch([[/wallet-balance/, () => ({ retCode: 10003, retMsg: "API key is invalid." })], [/query-api/, () => ({ retCode: 0, result: {} })]]);
    await expect(bybit.account(c)).rejects.toThrow("Bybit: API key is invalid.");
  });
});

describe("Binance futures", () => {
  const c = { key: "KEY", secret: "SECRET", env: "demo" };
  const exchangeInfo = () => ({
    symbols: [{ symbol: "ETHUSDT", quoteAsset: "USDT", filters: [{ filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001", maxQty: "10000" }, { filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "MIN_NOTIONAL", notional: "20" }] }],
  });

  it("opens, then places the stop and target as conditional algo orders that close the position", async () => {
    const calls = mockFetch([
      [/exchangeInfo/, exchangeInfo],
      [/bookTicker/, () => ({ bidPrice: "3000.00", askPrice: "3000.10" })],
      [/POST .*\/fapi\/v1\/order\?/, () => ({ executedQty: "0.4", avgPrice: "3000.12" })],
      [/POST .*algoOrder/, () => ({ algoId: 1 })],
    ]);
    const res = await binance.open(c, { symbol: "ETHUSDT", side: "buy", riskMoney: 20, sl: 2950, tp: 3100, comment: "bt:abcd1234", magic: 1 });
    expect(res).toMatchObject({ ref: "ETHUSDT", size: 0.4, entry: 3000.12 });
    const algo = calls.filter((x) => x.url.includes("algoOrder")).map((x) => Object.fromEntries(new URL(x.url).searchParams));
    expect(algo.map((a) => [a.type, a.triggerPrice, a.side, a.closePosition, a.algoType])).toEqual([
      ["STOP_MARKET", "2950.00", "SELL", "true", "CONDITIONAL"],
      ["TAKE_PROFIT_MARKET", "3100.00", "SELL", "true", "CONDITIONAL"],
    ]);
    const signed = new URL(calls[2]!.url);
    const sig = signed.searchParams.get("signature");
    signed.searchParams.delete("signature");
    expect(sig).toBe(createHmac("sha256", "SECRET").update(signed.searchParams.toString()).digest("hex"));
    expect(calls[2]!.headers["X-MBX-APIKEY"]).toBe("KEY");
    expect(calls[2]!.url.startsWith("https://demo-fapi.binance.com/")).toBe(true);
  });

  it("never leaves a position without its stop: if the stop is refused, the trade is closed again", async () => {
    const calls = mockFetch([
      [/exchangeInfo/, exchangeInfo],
      [/bookTicker/, () => ({ bidPrice: "3000.00", askPrice: "3000.10" })],
      [/POST .*\/fapi\/v1\/order\?/, () => ({ executedQty: "0.4", avgPrice: "3000.12" })],
      [/POST .*algoOrder/, () => new Response(JSON.stringify({ code: -2021, msg: "Order would immediately trigger." }), { status: 400 })],
      [/positionRisk/, () => [{ symbol: "ETHUSDT", positionAmt: "0.4" }]],
      [/DELETE/, () => ({})],
    ]);
    await expect(binance.open(c, { symbol: "ETHUSDT", side: "buy", riskMoney: 20, sl: 2950, tp: null, comment: "bt", magic: 1 })).rejects.toThrow(/closed again/);
    const close = calls.filter((x) => x.method === "POST" && x.url.includes("/fapi/v1/order?")).at(-1)!;
    expect(Object.fromEntries(new URL(close.url).searchParams)).toMatchObject({ side: "SELL", type: "MARKET", quantity: "0.4", reduceOnly: "true" });
  });

  it("refuses orders below Binance's minimum value", async () => {
    mockFetch([[/exchangeInfo/, exchangeInfo], [/bookTicker/, () => ({ bidPrice: "3000.00", askPrice: "3000.10" })]]);
    await expect(binance.open(c, { symbol: "ETHUSDT", side: "buy", riskMoney: 0.1, sl: 2950, tp: null, comment: "bt", magic: 1 })).rejects.toThrow(/at least 20 USDT/);
  });
});

describe("MetaTrader 5 in the cloud (MetaApi)", () => {
  it("sizes lots from MT5's own tick value and sends the order with the stop and target", async () => {
    vi.stubEnv("METAAPI_TOKEN", "site-token");
    const calls = mockFetch([
      [/servers\/mt-client-api/, () => ({ domain: "agiliumtrade.ai" })],
      [/specification/, () => ({ symbol: "XAUUSDm", tickSize: 0.01, minVolume: 0.01, maxVolume: 200, volumeStep: 0.01, digits: 2 })],
      [/current-price/, () => ({ bid: 2400.0, ask: 2400.2, lossTickValue: 0.01, profitTickValue: 0.01 })],
      [/POST .*\/trade$/, () => ({ numericCode: 10009, stringCode: "TRADE_RETCODE_DONE", message: "Request completed", orderId: "9", positionId: "46214692" })],
    ]);
    const c = { account_id: "acc1", region: "london" };
    const res = await metaapi.open(c, { symbol: "XAUUSDm", side: "buy", riskMoney: 20, sl: 2390.2, tp: 2420.2, comment: "bt:abcd1234", magic: 770001 });
    // $1 per lot per $1 move (0.01 per 0.01 tick); $20 over a $10 stop → 2 lots... × 1/1 → 2.00.
    expect(res).toEqual({ ref: "46214692", size: 2, entry: 2400.2 });
    const order = calls.find((x) => x.method === "POST")!;
    expect(order.url).toBe("https://mt-client-api-v1.london.agiliumtrade.ai/users/current/accounts/acc1/trade");
    expect(order.headers["auth-token"]).toBe("site-token");
    expect(order.body).toEqual({ actionType: "ORDER_TYPE_BUY", symbol: "XAUUSDm", volume: 2, stopLoss: 2390.2, takeProfit: 2420.2, comment: "bt:abcd1234", magic: 770001 });
  });

  it("says what is wrong when MetaApi refuses the token", async () => {
    mockFetch([[/accounts$/, () => new Response(JSON.stringify({ id: "x", error: "UnauthorizedError", message: "Failed to authorize user due to invalid auth-token header" }), { status: 401 })]]);
    const { createMetaApiAccount } = await import("@/lib/brokers/api/metaapi");
    const input = { login: "492123043", password: "p", server: "Exness-MT5Trial9", name: "n" };
    await expect(createMetaApiAccount({ ...input, token: "my-metaapi-password" })).rejects.toThrow(/isn't a MetaApi API token/);
    const jwt = `eyJhbGciOiJSUzUxMiJ9.${"a".repeat(120)}.${"b".repeat(60)}`;
    await expect(createMetaApiAccount({ ...input, token: jwt })).rejects.toThrow(/didn't accept this API token/);
  });

  it("explains MT5 refusals and a missing token", async () => {
    await expect(metaapi.account({ account_id: "a", region: "london" })).rejects.toThrow(/no API token/);
    vi.stubEnv("METAAPI_TOKEN", "t");
    mockFetch([
      [/servers\/mt-client-api/, () => ({ domain: "agiliumtrade.ai" })],
      [/POST .*\/trade$/, () => ({ numericCode: 10019, stringCode: "TRADE_RETCODE_NO_MONEY", message: "Not enough money" })],
    ]);
    await expect(metaapi.close({ account_id: "a", region: "london" }, { ref: "1", symbol: "X", side: "buy", size: 1, opened_at: "" })).rejects.toThrow("MT5 refused the order: Not enough money");
  });
});

describe("TradeLocker", () => {
  it("sizes forex lots from the contract size and finds the new position from the order", async () => {
    const calls = mockFetch([
      [/auth\/jwt\/token/, () => ({ accessToken: "A", refreshToken: "R" })],
      [/\/instruments$/, () => ({ d: { instruments: [{ tradableInstrumentId: 278, name: "EURUSD", routes: [{ id: 451, type: "TRADE" }, { id: 452, type: "INFO" }] }] } })],
      [/\/trade\/quotes/, () => ({ d: { bp: 1.1, ap: 1.1001 } })],
      [/\/trade\/instruments\/278/, () => ({ d: { contractSize: 100000, lotStep: 0.01, minOrderSize: 0.01 } })],
      [/\/state$/, () => ({ d: { accountDetailsData: [1000, 1000] } })],
      [/\/trade\/config/, () => ({ d: { accountDetailsConfig: { columns: [{ id: "balance" }, { id: "projectedBalance" }] }, ordersHistoryConfig: { columns: [{ id: "id" }, { id: "status" }, { id: "positionId" }] } } })],
      [/all-accounts/, () => ({ accounts: [{ id: 1, currency: "USD", accNum: 1 }] })],
      [/POST .*\/orders$/, () => ({ s: "ok", d: { orderId: 555 } })],
      [/ordersHistory/, () => ({ d: { ordersHistory: [[555, "Filled", 888]] } })],
    ]);
    const c = { email: "e", password: "p", server: "OSP-DEMO", env: "demo", account_id: "1", acc_num: "1" };
    const res = await tradelocker.open(c, { symbol: "EURUSD", side: "buy", riskMoney: 20, sl: 1.0981, tp: null, comment: "bt:abcd1234", magic: 1 });
    // $20 ÷ (0.002 × 100,000) = 0.10 lots.
    expect(res).toEqual({ ref: "888", size: 0.1, entry: 1.1001 });
    const order = calls.find((x) => x.method === "POST" && x.url.endsWith("/orders"))!;
    expect(order.url).toBe("https://demo.tradelocker.com/backend-api/trade/accounts/1/orders");
    expect(order.headers).toMatchObject({ Authorization: "Bearer A", accNum: "1" });
    expect(order.body).toMatchObject({ qty: "0.1", routeId: "451", side: "buy", type: "market", validity: "IOC", tradableInstrumentId: "278", stopLoss: 1.0981, stopLossType: "absolute" });
  });
});

describe("cTrader", () => {
  it("authorises the app and account, then sends a market order with relative stop and target", async () => {
    vi.stubEnv("CTRADER_CLIENT_ID", "cid");
    vi.stubEnv("CTRADER_CLIENT_SECRET", "csecret");
    const sent: Array<{ payloadType: number; payload: Record<string, unknown> }> = [];
    class FakeWS {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw: string) {
        const m = JSON.parse(raw) as { clientMsgId: string; payloadType: number; payload: Record<string, unknown> };
        sent.push(m);
        const reply = (payloadType: number, payload: Record<string, unknown>) =>
          setTimeout(() => this.onmessage?.({ data: JSON.stringify({ clientMsgId: m.clientMsgId, payloadType, payload }) }), 0);
        switch (m.payloadType) {
          case 2100: return reply(2101, {});
          case 2102: return reply(2103, {});
          case 2114: return reply(2115, { symbol: [{ symbolId: 1, symbolName: "EURUSD", baseAssetId: 1, quoteAssetId: 2 }] });
          case 2112: return reply(2113, { asset: [{ assetId: 1, name: "EUR" }, { assetId: 2, name: "USD" }] });
          case 2116: return reply(2117, { symbol: [{ symbolId: 1, digits: 5, pipPosition: 4, lotSize: 10_000_000, minVolume: 100_000, stepVolume: 100_000, maxVolume: 1e10 }] });
          case 2137: return reply(2138, { trendbar: [{ low: 110000, deltaClose: 0, deltaOpen: 0, deltaHigh: 0, utcTimestampInMinutes: 1 }] });
          case 2121: return reply(2122, { trader: { balance: 100000, moneyDigits: 2, depositAssetId: 2, brokerName: "Demo Broker", traderLogin: 5 } });
          case 2187: return reply(2188, { positionUnrealizedPnL: [], moneyDigits: 2 });
          case 2106:
            reply(2126, { executionType: 2 });
            return reply(2126, { executionType: 3, position: { positionId: 4242, price: 1.10002 } });
        }
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", FakeWS);
    const c = { access_token: "AT", account_id: "123", live: "0" };
    const res = await ctrader.open(c, { symbol: "EURUSD", side: "sell", riskMoney: 20, sl: 1.102, tp: 1.096, comment: "bt:abcd1234", magic: 1 });
    expect(res).toEqual({ ref: "4242", size: 0.1, entry: 1.10002 });
    expect(sent[0]).toMatchObject({ payloadType: 2100, payload: { clientId: "cid", clientSecret: "csecret" } });
    expect(sent[1]).toMatchObject({ payloadType: 2102, payload: { ctidTraderAccountId: 123, accessToken: "AT" } });
    const order = sent.find((m) => m.payloadType === 2106)!;
    // $20 over a 0.002 stop = 10,000 units = 1,000,000 in cTrader's 1/100-unit volume (0.1 lot).
    expect(order.payload).toMatchObject({ symbolId: 1, orderType: 1, tradeSide: 2, volume: 1_000_000, relativeStopLoss: 200, relativeTakeProfit: 400 });
  });
});
