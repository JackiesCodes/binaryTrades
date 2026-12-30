import { afterEach, describe, expect, it, vi } from "vitest";

import { runBacktest } from "@/lib/strategies/backtest";
import { sampleCandles, scriptStrategy } from "@/lib/strategies/script";
import { SCRIPT_TEMPLATES } from "@/lib/strategies/script-templates";

afterEach(() => vi.unstubAllGlobals());

describe("Connection test script", () => {
  it("opens a trade, alternates buy and sell, and closes each itself after 2 candles unless stopped first", async () => {
    const tpl = SCRIPT_TEMPLATES.find((t) => t.id === "connection_test")!;
    const strat = await scriptStrategy(tpl.code, tpl.name);
    const candles = sampleCandles(200);
    const r = runBacktest(candles, strat, {}, { initialBalance: 1000, riskPercent: 1, riskAmount: 2, costPercent: 0, timeframe: 60 });
    expect(r.trades.length).toBeGreaterThan(20);
    expect(new Set(r.trades.map((t) => t.side))).toEqual(new Set(["buy", "sell"]));
    for (const t of r.trades) {
      expect(["signal", "stop", "target", "end"]).toContain(t.reason);
      expect(Math.abs(t.stop - t.entry) / t.entry).toBeCloseTo(0.001, 3);
      if (t.reason === "signal") expect((t.exit_epoch - t.entry_epoch) / 60).toBeLessThanOrEqual(3);
    }
  });
});
