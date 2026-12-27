import { beforeAll, describe, expect, it } from "vitest";

import { runBacktest } from "@/lib/strategies/backtest";
import { checkScript, loadScriptEngine, runScript, scriptStrategy } from "@/lib/strategies/script";
import { SCRIPT_TEMPLATES } from "@/lib/strategies/script-templates";
import type { Candle } from "@/lib/strategies/types";
import type { QuickJSWASMModule } from "quickjs-emscripten";

const code = SCRIPT_TEMPLATES.find((t) => t.id === "two_candle_avg_move")!.code;
let qjs: QuickJSWASMModule;
beforeAll(async () => {
  qjs = await loadScriptEngine();
});

/** Candles from [open, close, high?, low?], with small wicks so stops are only hit where meant. */
const candles = (oc: Array<[number, number, number?, number?]>): Candle[] =>
  oc.map(([o, c, hi, lo], i) => ({ epoch: 1_800_000_000 + i * 900, open: o, close: c, high: hi ?? Math.max(o, c) + 0.1, low: lo ?? Math.min(o, c) - 0.1 }));

describe("Two-candle momentum · average-move stop & target", () => {
  it("is a valid script with its inputs", async () => {
    expect((await checkScript(code)).inputs).toEqual({ direction: 0, tp_multiple: 1, sl_multiple: 1, opposite: 0, min_move: 0 });
  });

  it("BUY: target and stop are the average % move of the two candles, from the entry (the worked example)", () => {
    // +0.0407% and +0.0677% → average 0.0542%; entry 7,388.0 → target ~7,392.0, stop ~7,384.0.
    const run = runScript(qjs, code, candles([[7380, 7383], [7383, 7388]]), {});
    const lv = run.levels.get(1)!;
    const avg = ((3 / 7380) * 100 + (5 / 7383) * 100) / 2;
    expect(avg).toBeCloseTo(0.0542, 4);
    expect(lv.target).toBeCloseTo(7388 * (1 + avg / 100), 6);
    expect(lv.stop).toBeCloseTo(7388 * (1 - avg / 100), 6);
    expect(lv.target!).toBeCloseTo(7392.0, 1);
    expect(lv.stop!).toBeCloseTo(7384.0, 1);
    expect(run.positions[1]).toBe(1);
  });

  it("SELL mirrors it: target below, stop above, the same distance", () => {
    const run = runScript(qjs, code, candles([[100, 99.5], [99.5, 98.5]]), {});
    const lv = run.levels.get(1)!;
    const avg = ((0.5 / 100) * 100 + (1 / 99.5) * 100) / 2;
    expect(run.positions[1]).toBe(-1);
    expect(lv.target).toBeCloseTo(98.5 * (1 - avg / 100), 9);
    expect(lv.stop).toBeCloseTo(98.5 * (1 + avg / 100), 9);
    expect(98.5 - lv.target!).toBeCloseTo(lv.stop! - 98.5, 9);
  });

  it("one trade at a time; the multiples scale the distances", () => {
    // BUY at 101.5 (average ~0.75%: target ~102.26, stop ~100.74). Bar 2 is another bullish setup
    // (body 1.1 > 1.0) that stays between them, so the buy is still open and the setup is skipped.
    const c = candles([[100, 100.5], [100.5, 101.5], [100.8, 101.9, 102.0, 100.8], [101.9, 102.0, 102.05, 101.85]]);
    const run = runScript(qjs, code, c, {});
    expect([...run.levels.keys()]).toEqual([1]);
    const wide = runScript(qjs, code, c, { tp_multiple: 2, sl_multiple: 0.5 }).levels.get(1)!;
    const base = run.levels.get(1)!;
    expect(wide.target! - 101.5).toBeCloseTo(2 * (base.target! - 101.5), 9);
    expect(101.5 - wide.stop!).toBeCloseTo(0.5 * (101.5 - base.stop!), 9);
  });

  it("with Fixed $20 risk, every stop loses $20 and every target wins $20", async () => {
    // Setups that alternate between reaching the target and the stop.
    const bars: Candle[] = [];
    let p = 1000;
    const push = (o: number, c: number, hi?: number, lo?: number) => {
      bars.push({ epoch: 1_800_000_000 + bars.length * 900, open: o, close: c, high: hi ?? Math.max(o, c), low: lo ?? Math.min(o, c) });
      p = c;
    };
    for (let k = 0; k < 6; k++) {
      for (let q = 0; q < 3; q++) push(p, p); // dojis: no signal
      push(p, p + 1);
      push(p, p + 3); // BUY: average ≈ (0.1% + 0.3%) / 2 of ~1000 ≈ 2 points
      const move = k % 2 === 0 ? 5 : -5; // next candle runs through the target, or through the stop
      push(p, p, Math.max(p, p + move), Math.min(p, p + move));
      push(p, p);
    }
    const def = await scriptStrategy(code);
    const res = runBacktest(bars, def, {}, { initialBalance: 10_000, riskPercent: 1, riskAmount: 20, costPercent: 0, timeframe: 900 });
    const pnls = res.trades.map((t) => Math.round(t.pnl * 100) / 100);
    expect(pnls).toEqual([20, -20, 20, -20, 20, -20]);
  });

  it("opposite = 1 trades against the signal, with the same distances on the other side", () => {
    const c = candles([[7380, 7383], [7383, 7388]]); // two bullish candles: normally a BUY
    const normal = runScript(qjs, code, c, {});
    const flipped = runScript(qjs, code, c, { opposite: 1 });
    expect(flipped.positions[1]).toBe(-1);
    const n = normal.levels.get(1)!, f = flipped.levels.get(1)!;
    expect(f.target).toBeCloseTo(n.stop!, 9); // SELL target where the BUY's stop was
    expect(f.stop).toBeCloseTo(n.target!, 9);
  });

  it("min_move skips setups whose stop would be too close", () => {
    const c = candles([[7380, 7383], [7383, 7388]]); // average move ~0.0542%
    expect(runScript(qjs, code, c, { min_move: 0.05 }).positions[1]).toBe(1);
    expect(runScript(qjs, code, c, { min_move: 0.06 }).levels.size).toBe(0);
    expect(runScript(qjs, code, c, { min_move: 0.06, sl_multiple: 2 }).positions[1]).toBe(1); // stop 2× the average
  });
});
