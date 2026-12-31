import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runBacktest } from "@/lib/strategies/backtest";
import { checkScript, higherTimeframes, loadScriptEngine, runScript, scriptStrategy } from "@/lib/strategies/script";
import { SCRIPT_TEMPLATES } from "@/lib/strategies/script-templates";
import type { Candle } from "@/lib/strategies/types";
import { clearCandleCache, deps, scriptContext } from "@/lib/trading/engine";
import { newId, nowIso, resetStore } from "@/lib/trading/store";
import type { Bot } from "@/lib/trading/types";
import type { QuickJSWASMModule } from "quickjs-emscripten";

const code = SCRIPT_TEMPLATES.find((t) => t.id === "trend_stack")!.code;
const T0 = 1_800_000_000 - (1_800_000_000 % 14400); // starts on a 4H boundary
let qjs: QuickJSWASMModule;
beforeAll(async () => {
  qjs = await loadScriptEngine();
});

/** 1m candles from a price function (open = previous close). */
function minutes(n: number, price: (i: number) => number): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const open = price(i - 1), close = price(i);
    return { epoch: T0 + i * 60, open, close, high: Math.max(open, close) + 0.05, low: Math.min(open, close) - 0.05 };
  });
}

describe("higher(seconds) in scripts", () => {
  it("finds the timeframes a script reads", () => {
    expect(higherTimeframes(code)).toEqual([900, 14400]);
    expect(higherTimeframes("higher(60); higher( 3600 ); higher(3600, 2); higher(x)")).toEqual([3600]);
  });

  it("builds higher candles from the bars and never shows one before it has closed", () => {
    const c = minutes(40, (i) => 100 + i);
    const probe = `const h = higher(900);
function onBar(i) { if (i === 13 || i === 14 || i === 39) console.log(i, h.at(i), h.at(i) >= 0 ? [h.open[h.at(i)], h.high[h.at(i)], h.low[h.at(i)], h.close[h.at(i)]].join("/") : "-"); }`;
    const run = runScript(qjs, probe, c, {});
    // Bar 14 closes the first 15 minutes (bars 0–14); bar 13 doesn't. Bar 39 still sits in the third.
    expect(run.logs).toEqual(["13 -1 -", "14 0 99/114.05/98.95/114", "39 1 114/129.05/113.95/129"]);
  });

  it("uses the candles a live bot downloaded when it has them", () => {
    const c = minutes(30, () => 100);
    const higher = { "900": [{ epoch: T0, open: 1, high: 2, low: 0.5, close: 1.5 }] };
    const run = runScript(qjs, `const h = higher(900); function onBar(i) { if (i === 29) console.log(h.close[h.at(i)]); }`, c, {}, {
      live: false, account: null, broker_position: null, higher,
    });
    expect(run.logs).toEqual(["1.5"]);
  });

  it("explains a timeframe that can't work", async () => {
    await expect(checkScript(`const h = higher(90); function onBar(i) {}`)).rejects.toThrow(/higher\(seconds\)/);
    await expect(checkScript(`const h = higher(n); function onBar(i) {}`)).rejects.toThrow(); // n isn't defined
  });
});

describe("Trend stack template", () => {
  // Zigzag: a 4H swing every ~6 hours on a slope, with a faster 15m zigzag on top, so both show HH+HL (or LH+LL).
  const zigzag = (dir: 1 | -1) => (i: number) =>
    1000 + dir * i * 0.012 + 15 * Math.sin((2 * Math.PI * i) / 2160) + 2 * Math.sin((2 * Math.PI * i) / 120) + 0.4 * Math.sin(i * 1.7);
  const P = { swing_4h: 2, swing_15m: 2 };

  it("is a valid script with the expected inputs", async () => {
    expect((await checkScript(code)).inputs).toEqual({ swing_4h: 5, swing_15m: 3, profit: 1, spread: 0.2, stop: 5 });
  });

  for (const dir of [1, -1] as const) {
    it(`only ${dir === 1 ? "buys in an uptrend" : "sells in a downtrend"}, with a $5 stop and a $1 target (+ spread on buys)`, () => {
      const c = minutes(12_000, zigzag(dir));
      const run = runScript(qjs, code, c, P);
      const entries = [...run.levels.entries()];
      expect(entries.length).toBeGreaterThan(5);
      expect(run.positions.some((p) => p === -dir)).toBe(false);
      for (const [i, lv] of entries) {
        expect(lv.stop).toBeCloseTo(c[i]!.close - dir * 5, 6);
        expect(lv.target).toBeCloseTo(c[i]!.close + dir * (dir === 1 ? 1.2 : 1), 6);
        expect(lv.restart).toBe(true);
      }
    });
  }

  it("backtests: most trades close at the target, and it opens again after one", async () => {
    const c = minutes(12_000, zigzag(1));
    const def = await scriptStrategy(code);
    const r = runBacktest(c, def, P, { initialBalance: 100, riskPercent: 5, costPercent: 0, timeframe: 60 });
    expect(r.trades.length).toBeGreaterThan(5);
    const reasons = r.trades.map((t) => t.reason);
    expect(reasons.filter((x) => x === "target").length).toBeGreaterThan(reasons.length / 2);
    // Re-entry after a target: some trade opens within two minutes of the previous one's target.
    const again = r.trades.some((t, k) => k > 0 && r.trades[k - 1]!.reason === "target" && t.entry_epoch - r.trades[k - 1]!.exit_epoch <= 180);
    expect(again).toBe(true);
  });
});

describe("live bots get their higher timeframes", () => {
  beforeEach(() => {
    process.env.DATA_FILE = join(mkdtempSync(join(tmpdir(), "amogana-")), "store.json");
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    resetStore();
    clearCandleCache();
  });

  it("downloads 4H and 15m candles from the bot's price source (closed ones only)", async () => {
    const asked: number[] = [];
    const saved = deps.candles;
    deps.candles = async (_s, g, count) => {
      asked.push(g);
      const now = Math.floor(Date.now() / 1000 / g) * g;
      return Array.from({ length: count }, (_, i) => ({ epoch: now - (count - 1 - i) * g, open: 1, high: 1, low: 1, close: g }));
    };
    try {
      const bot: Bot = {
        id: newId(), user_id: "u1", name: "Stack", source: "builtin", broker_account_id: null, symbol: "frxXAUUSD", data_symbol: "frxXAUUSD",
        price_source: "deriv", timeframe: 60, strategy: { id: "script", params: {}, code }, status: "running", paused_reason: null,
        risk_percent: 1, deriv_multiplier: 0, magic: 1, webhook_passphrase: "x", last_bar_epoch: null, last_signal_at: null, created_at: nowIso(),
      };
      const ctx = await scriptContext(bot);
      expect(asked.sort((a, b) => a - b)).toEqual([900, 14400]);
      expect(ctx.higher?.["900"]?.length).toBe(299); // the still-forming candle is left out
      expect(ctx.higher?.["14400"]?.at(-1)?.close).toBe(14400);
    } finally {
      deps.candles = saved;
    }
  });
});
