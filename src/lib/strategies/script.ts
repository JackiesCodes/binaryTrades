import "server-only";

import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSWASMModule } from "quickjs-emscripten";

import { looksLikePine } from "@/lib/strategies/script-templates";
import type { Candle, StrategyDefinition, TradeLevels } from "@/lib/strategies/types";
import { atrSeries } from "@/lib/strategies";
import { createPositionSim } from "@/lib/strategies/backtest";
import { inTradingHours, type TradingHours } from "@/lib/trading/hours";
import type { TrailConfig } from "@/lib/trading/trail";

export { looksLikePine };

/**
 * Script bots: strategies written (or pasted) as JavaScript by the owner.
 *
 * Scripts never run in the server's own JavaScript engine. Each run gets a fresh
 * QuickJS interpreter compiled to WebAssembly, with no access to the network,
 * files, environment variables or the app's code, a 3-second time budget and a
 * 64 MB memory cap. The only things a script sees are the candles, its inputs and
 * the indicator helpers defined in PRELUDE below; the only thing it returns is a
 * position (long / short / flat) for each bar.
 */

export const SCRIPT_STRATEGY_ID = "script";
export const MAX_SCRIPT_LENGTH = 50_000;

const TIME_BUDGET_MS = 3000;
const MEMORY_LIMIT = 64 * 1024 * 1024;
const MAX_LOG_LINES = 50;

export class ScriptError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(line ? `Line ${line}: ${message}` : message);
  }
}

let quickjs: Promise<QuickJSWASMModule> | null = null;

/** Loads the WebAssembly interpreter once per server process. */
export function loadScriptEngine(): Promise<QuickJSWASMModule> {
  quickjs ??= getQuickJS().catch((error) => {
    quickjs = null;
    throw error;
  });
  return quickjs;
}

// Runs inside the sandbox before the user's script. Plain JavaScript (ES2020).
// Indicator results are cached per input series, so calling ema(close, 20) inside
// onBar() on every bar costs the same as calling it once.
const PRELUDE = String.raw`
"use strict";
const __bars = JSON.parse(globalThis.__BARS_JSON);
const __params = JSON.parse(globalThis.__PARAMS_JSON);
const __context = JSON.parse(globalThis.__CONTEXT_JSON);
/** True when running for a live bot, false in tests and backtests. */
const live = Boolean(__context.live);
/** The trading account: { broker, balance, equity, currency, is_demo }. */
const account = Object.freeze(__context.account || null);
/** Live only: this bot's open position at the broker, { side, entry, size, pnl } — or null. */
const brokerPosition = __context.broker_position ? Object.freeze(__context.broker_position) : null;
/** The bot's "Protect profits" setting, { start_r, distance_r, no_target } — or null when off. */
const protect = __context.trail ? Object.freeze(__context.trail) : null;
/** The farthest a stop can be from the entry at this price (Deriv: price ÷ multiplier; otherwise Infinity). */
function maxStopDistance(price) {
  const m = Number(__context.multiplier);
  return m > 0 && price > 0 ? price / m : Infinity;
}
/** Whether a trade from a signal on bar i may open (the bot's trading hours; true when none are set). */
function canOpen(i) {
  const c = __context.can_open;
  return !c || c[i] !== 0;
}
/**
 * The trade the system holds while onBar(i) runs, after bar i: { side: "long" | "short" | null,
 * entryIndex (the signal's candle), entryPrice (the fill), barsHeld, stop, target, trailStop }. It is the real one — closed by its
 * stop, target, trailing stop, Deriv's stake limit, or skipped outside trading hours, exactly as the
 * bot, tests and Bot on chart close it. Live, on the latest candle, it is the trade at the broker.
 */
let position = { side: null, entryIndex: null, entryPrice: null, barsHeld: 0, stop: null, target: null, trailStop: null };
/** The last trade that closed: { index, side, reason: "stop" | "target" | "trail" | "signal", price, pnl } — or null. */
let lastExit = null;
const __inputs = {};
const __logs = [];
const bars = __bars.map((b) => ({ time: b.epoch, open: b.open, high: b.high, low: b.low, close: b.close }));
const time = bars.map((b) => b.time);
const open = bars.map((b) => b.open);
const high = bars.map((b) => b.high);
const low = bars.map((b) => b.low);
const close = bars.map((b) => b.close);
const hl2 = bars.map((b) => (b.high + b.low) / 2);
const hlc3 = bars.map((b) => (b.high + b.low + b.close) / 3);
const console = {
  log: (...args) => {
    if (__logs.length < ${MAX_LOG_LINES}) __logs.push(args.map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a))).join(" "));
  },
};

function input(name, defaultValue) {
  if (typeof name !== "string" || !name) throw new Error("input(name, defaultValue): name must be a text like \"fast\"");
  if (typeof defaultValue !== "number" || !isFinite(defaultValue)) throw new Error("input(\"" + name + "\", …): the default must be a number");
  __inputs[name] = defaultValue;
  const v = Number(__params[name]);
  return Object.prototype.hasOwnProperty.call(__params, name) && isFinite(v) ? v : defaultValue;
}

const __cache = new Map();
function __memo(kind, src, args, compute) {
  if (!Array.isArray(src)) throw new Error(kind + "(): the first argument must be a series such as close");
  let bySrc = __cache.get(src);
  if (!bySrc) { bySrc = new Map(); __cache.set(src, bySrc); }
  const key = kind + ":" + args.join(",");
  if (!bySrc.has(key)) bySrc.set(key, compute());
  return bySrc.get(key);
}
function __len(n, kind) {
  if (!Number.isInteger(n) || n < 1) throw new Error(kind + "(): length must be a whole number ≥ 1");
  return n;
}

function sma(src, n) {
  __len(n, "sma");
  return __memo("sma", src, [n], () => {
    const out = new Array(src.length).fill(NaN);
    let sum = 0;
    for (let i = 0; i < src.length; i++) {
      sum += src[i];
      if (i >= n) sum -= src[i - n];
      if (i >= n - 1) out[i] = sum / n;
    }
    return out;
  });
}
function ema(src, n) {
  __len(n, "ema");
  return __memo("ema", src, [n], () => {
    const out = new Array(src.length).fill(NaN);
    const k = 2 / (n + 1);
    let prev = NaN;
    for (let i = 0; i < src.length; i++) {
      if (i === n - 1) { let s = 0; for (let j = 0; j < n; j++) s += src[j]; prev = s / n; }
      else if (i >= n) prev = src[i] * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  });
}
function rma(src, n) {
  __len(n, "rma");
  return __memo("rma", src, [n], () => {
    const out = new Array(src.length).fill(NaN);
    let prev = NaN;
    for (let i = 0; i < src.length; i++) {
      if (i === n - 1) { let s = 0; for (let j = 0; j < n; j++) s += src[j]; prev = s / n; }
      else if (i >= n) prev = (prev * (n - 1) + src[i]) / n;
      out[i] = prev;
    }
    return out;
  });
}
function rsi(src, n) {
  __len(n, "rsi");
  return __memo("rsi", src, [n], () => {
    const out = new Array(src.length).fill(NaN);
    let gain = 0, loss = 0;
    for (let i = 1; i < src.length; i++) {
      const d = src[i] - src[i - 1];
      const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
      if (i <= n) { gain += g; loss += l; if (i === n) { gain /= n; loss /= n; } else continue; }
      else { gain = (gain * (n - 1) + g) / n; loss = (loss * (n - 1) + l) / n; }
      out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
    return out;
  });
}
function atr(n) {
  __len(n, "atr");
  return __memo("atr", close, [n], () => {
    const tr = bars.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))));
    return rma(tr, n);
  });
}
function highest(src, n) {
  __len(n, "highest");
  return __memo("highest", src, [n], () => src.map((_, i) => (i < n - 1 ? NaN : Math.max(...src.slice(i - n + 1, i + 1)))));
}
function lowest(src, n) {
  __len(n, "lowest");
  return __memo("lowest", src, [n], () => src.map((_, i) => (i < n - 1 ? NaN : Math.min(...src.slice(i - n + 1, i + 1)))));
}
function stdev(src, n) {
  __len(n, "stdev");
  return __memo("stdev", src, [n], () => {
    const mean = sma(src, n);
    return src.map((_, i) => {
      if (i < n - 1) return NaN;
      let s = 0;
      for (let j = i - n + 1; j <= i; j++) s += (src[j] - mean[i]) ** 2;
      return Math.sqrt(s / n);
    });
  });
}
function bollinger(src, n, mult) {
  const m = mult === undefined ? 2 : mult;
  return __memo("bollinger", src, [n, m], () => {
    const mid = sma(src, n), sd = stdev(src, n);
    return { middle: mid, upper: mid.map((v, i) => v + m * sd[i]), lower: mid.map((v, i) => v - m * sd[i]) };
  });
}
function macd(src, fast, slow, signal) {
  const f = fast || 12, s = slow || 26, g = signal || 9;
  return __memo("macd", src, [f, s, g], () => {
    const fa = ema(src, f), sl = ema(src, s);
    const line = src.map((_, i) => fa[i] - sl[i]);
    const firstValid = line.findIndex((v) => !isNaN(v));
    const sig = new Array(src.length).fill(NaN);
    if (firstValid >= 0) {
      const tail = ema(line.slice(firstValid), g);
      for (let i = 0; i < tail.length; i++) sig[firstValid + i] = tail[i];
    }
    return { macd: line, signal: sig, histogram: line.map((v, i) => v - sig[i]) };
  });
}
/**
 * Candles of a higher timeframe (seconds, e.g. 900 = 15m, 14400 = 4H): { time, open, high, low, close, at(i) }.
 * at(i) is the index of the last higher candle that had CLOSED when bar i closed (-1 if none), so
 * h.close[h.at(i)] never looks ahead. Live: the bot's own price feed. Tests: built from these bars.
 */
const __step = bars.length > 1 ? Math.max(1, Math.min(...bars.slice(1, 50).map((b, k) => b.time - bars[k].time).filter((d) => d > 0))) : 60;
const __higher = new Map();
function higher(tf) {
  if (!Number.isInteger(tf) || tf <= __step || tf % __step !== 0) throw new Error("higher(seconds): use a whole number of seconds larger than this bot's candles and a multiple of them, e.g. higher(900) for 15 minutes or higher(14400) for 4 hours");
  if (__higher.has(tf)) return __higher.get(tf);
  let src = __context.higher && __context.higher[String(tf)];
  if (!Array.isArray(src) || !src.length) {
    // Tests and charts: build them from the bars (only candles whose whole period is covered and closed).
    src = [];
    let cur = null;
    for (const b of bars) {
      const start = Math.floor(b.time / tf) * tf;
      if (!cur || cur.epoch !== start) { if (cur) src.push(cur); cur = { epoch: start, open: b.open, high: b.high, low: b.low, close: b.close }; }
      else { if (b.high > cur.high) cur.high = b.high; if (b.low < cur.low) cur.low = b.low; cur.close = b.close; }
    }
    if (cur) src.push(cur);
  }
  const h = { time: src.map((c) => c.epoch), open: src.map((c) => c.open), high: src.map((c) => c.high), low: src.map((c) => c.low), close: src.map((c) => c.close) };
  // Last higher candle closed when each bar closed.
  const closedAt = new Array(bars.length);
  let k = -1;
  for (let i = 0; i < bars.length; i++) {
    const t = bars[i].time + __step;
    while (k + 1 < h.time.length && h.time[k + 1] + tf <= t) k++;
    closedAt[i] = k;
  }
  h.at = (i) => (i >= 0 && i < closedAt.length ? closedAt[i] : -1);
  Object.freeze(h);
  __higher.set(tf, h);
  return h;
}
function __at(x, i) { return Array.isArray(x) ? x[i] : x; }
function crossover(a, b, i) { return i > 0 && __at(a, i - 1) <= __at(b, i - 1) && __at(a, i) > __at(b, i); }
function crossunder(a, b, i) { return i > 0 && __at(a, i - 1) >= __at(b, i - 1) && __at(a, i) < __at(b, i); }
function change(src, n) { const k = n || 1; return __memo("change", src, [k], () => src.map((v, i) => (i < k ? NaN : v - src[i - k]))); }
`;

// Turns every onBar() result into a position string: "1" long, "2" short, "0" flat.
// Turns every onBar() result into a position ("1" long, "2" short, "0" flat) plus, for
// bars that open a trade, the stop / target prices the script asked for.
const RUNNER = String.raw`
(() => {
  const hasAlert = typeof globalThis.__onAlert === "function";
  if (typeof globalThis.__onBar !== "function" && !hasAlert) {
    throw new Error("Your script must define onBar(i), onAlert(alert, i), or both — see the examples.");
  }
  // Alert-only scripts never trade on bars.
  const onBar = typeof globalThis.__onBar === "function" ? globalThis.__onBar : () => undefined;
  const simStep = globalThis.__sim;
  let pos = 0;
  let out = "";
  const levels = {};
  const wants = [];
  let held = null;
  for (let i = 0; i < bars.length; i++) {
    // The system's own trade simulation (the same rules as backtests, the preview and the bot) acts
    // on what the script wanted on the bars before, then tells the script what is really open.
    if (i >= 2) {
      const lv = levels[i - 1];
      const st = JSON.parse(simStep(JSON.stringify([i, wants[i - 1], wants[i - 2], lv ? lv[0] : null, lv ? lv[1] : null, lv ? lv[2] === 1 : false])));
      held = st.p;
      lastExit = st.x ? Object.freeze(st.x) : null;
    }
    let p = held;
    if (live && i === bars.length - 1) {
      // Live, the broker has the final word on the latest candle.
      const side = brokerPosition ? (brokerPosition.side === "buy" ? "long" : "short") : null;
      p = !side ? null : held && held.side === side ? held : { side, entryIndex: null, entryPrice: brokerPosition.entry, stop: null, target: null, trailStop: null };
    }
    // entryIndex is the candle of the signal (the trade fills at the next candle's open), as before.
    const signalAt = p && p.entryIndex !== null ? p.entryIndex - 1 : null;
    position = Object.freeze({
      side: p ? p.side : null,
      entryIndex: signalAt,
      entryPrice: p ? p.entryPrice : null,
      barsHeld: signalAt !== null ? i - signalAt : 0,
      stop: p ? p.stop : null,
      target: p ? p.target : null,
      trailStop: p ? p.trailStop : null,
    });
    const d = __decide(onBar(i), "onBar(" + i + ")");
    const next = d.action === undefined ? pos : d.action;
    // restart: close the current trade and open a fresh one now, even in the same direction.
    if (next !== 0 && (next !== pos || d.restart)) {
      if (d.stop !== undefined || d.target !== undefined || d.restart) levels[i] = [d.stop ?? null, d.target ?? null, d.restart ? 1 : 0];
    }
    pos = next;
    wants.push(pos);
    out += pos === -1 ? "2" : String(pos);
  }
  return JSON.stringify({ p: out, levels, inputs: __inputs, logs: __logs, alert: hasAlert, bar: typeof globalThis.__onBar === "function" });
})()
`;

// Shared by onBar and onAlert: "buy" / "sell" / "close" / nothing, or { action, stop, target }.
const DECIDE = String.raw`
function __decide(r, where) {
  if (r === undefined || r === null || r === "hold") return {};
  let action = r, stop, target, restart = false;
  if (typeof r === "object") {
    action = r.action;
    stop = r.stop;
    target = r.target;
    restart = r.restart === true;
    for (const [k, v] of [["stop", stop], ["target", target]]) {
      if (v !== undefined && v !== null && !(typeof v === "number" && isFinite(v) && v > 0)) throw new Error(where + ": " + k + " must be a price above 0");
    }
  }
  const map = { buy: 1, long: 1, sell: -1, short: -1, close: 0, flat: 0, exit: 0 };
  const a = typeof action === "number" ? action : map[action];
  if (a !== 1 && a !== -1 && a !== 0) {
    throw new Error(where + " returned " + JSON.stringify(r) + ' — return "buy", "sell", "close", nothing to hold, or { action, stop, target }');
  }
  return { action: a, stop: stop ?? undefined, target: target ?? undefined, restart: restart && a !== 0 };
}
`;

// Runs onAlert(alert) once, on the latest bar, for a TradingView alert.
const ALERT_RUNNER = String.raw`
(() => {
  const onAlert = globalThis.__onAlert;
  if (typeof onAlert !== "function") throw new Error("This script has no onAlert(alert) function.");
  const brokerSide = brokerPosition ? (brokerPosition.side === "buy" ? "long" : "short") : null;
  position = Object.freeze({ side: brokerSide, entryIndex: null, entryPrice: brokerPosition ? brokerPosition.entry : null, barsHeld: 0, stop: null, target: null, trailStop: null });
  const d = __decide(onAlert(JSON.parse(globalThis.__ALERT_JSON), bars.length - 1), "onAlert");
  return JSON.stringify({ d, logs: __logs });
})()
`;

export interface ScriptContext {
  live: boolean;
  account: { broker: string; balance: number; equity: number; currency: string; is_demo: boolean } | null;
  broker_position: { side: "buy" | "sell"; entry: number | null; size: number; pnl: number } | null;
  /** The bot's Protect profits setting: applied to the script's `position`, and readable as `protect`. */
  trail?: TrailConfig | null;
  /** Deriv multiplier: a trade closes when it loses its stake, price ÷ multiplier from the entry. */
  multiplier?: number | null;
  /** Trading hours: canOpen(i) in the script is false for bars whose trade would open outside them. */
  hours?: TradingHours | null;
  /**
   * Closed candles of the higher timeframes the script asks for with higher(seconds), keyed by seconds.
   * Live bots get them from their own price source; when missing (tests), they're built from the bars.
   */
  higher?: Record<string, Candle[]>;
}

/** Most higher timeframes one script may read, and how many candles of each a live bot downloads. */
export const MAX_HIGHER_TIMEFRAMES = 3;
export const HIGHER_CANDLES = 300;

/** The higher timeframes a script reads with higher(900), higher(14400)… (whole seconds above one minute, up to a week). */
export function higherTimeframes(code: string): number[] {
  const out = new Set<number>();
  for (const m of code.matchAll(/\bhigher\(\s*(\d+)\s*[,)]/g)) {
    const tf = Number(m[1]);
    if (tf > 60 && tf <= 7 * 86400 && tf % 60 === 0) out.add(tf);
  }
  return [...out].sort((a, b) => a - b).slice(0, MAX_HIGHER_TIMEFRAMES);
}

/** The context as the sandbox sees it: hours become one flag per bar (1 = may open on the next bar). */
function sandboxContext(context: ScriptContext, candles: Candle[]) {
  const { hours, ...rest } = context;
  if (!hours) return rest;
  const step = candles.length > 1 ? candles[1]!.epoch - candles[0]!.epoch : 60;
  const can_open = candles.map((c, i) => {
    const entryAt = candles[i + 1]?.epoch ?? (context.live ? Date.now() / 1000 : c.epoch + step);
    return inTradingHours(hours, new Date(entryAt * 1000)) ? 1 : 0;
  });
  return { ...rest, can_open };
}

const BACKTEST_CONTEXT: ScriptContext = {
  live: false,
  account: { broker: "backtest", balance: 10000, equity: 10000, currency: "USD", is_demo: true },
  broker_position: null,
};

export interface ScriptRun {
  positions: Int8Array;
  /** Stop / target prices the script set for trades opened on a given bar index. */
  levels: Map<number, TradeLevels>;
  /** Inputs the script declared with input(name, default), with their defaults. */
  inputs: Record<string, number>;
  logs: string[];
  /** The script defines onAlert(alert, i) for TradingView alerts. */
  hasOnAlert: boolean;
  /** The script defines onBar(i). */
  hasOnBar: boolean;
}

export interface AlertDecision {
  action: 1 | -1 | 0 | null;
  stop: number | null;
  target: number | null;
  logs: string[];
}

function evalOrThrow(ctx: QuickJSContext, code: string, filename: string): unknown {
  const result = ctx.evalCode(code, filename);
  if (result.error) {
    const err = ctx.dump(result.error) as { name?: string; message?: string; stack?: string } | string;
    result.error.dispose();
    if (typeof err === "string") throw new ScriptError(err);
    if (err?.message === "interrupted") throw new ScriptError(`Script took longer than ${TIME_BUDGET_MS / 1000}s — look for an endless loop.`);
    const line = Number(err?.stack?.match(/script\.js:(\d+)/)?.[1]) || undefined;
    const name = err?.name && err.name !== "Error" ? `${err.name}: ` : "";
    throw new ScriptError(`${name}${err?.message ?? "Script error"}`, line);
  }
  const value = ctx.dump(result.value);
  result.value.dispose();
  return value;
}

/** Loads the script into a fresh sandbox, then runs `runner` in it. Synchronous once the engine is loaded. */
function inSandbox(
  qjs: QuickJSWASMModule,
  code: string,
  candles: Candle[],
  params: Record<string, number>,
  context: ScriptContext,
  runner: string,
  extra: Record<string, string> = {},
  host: Record<string, (arg: string) => string> = {},
): string {
  if (code.length > MAX_SCRIPT_LENGTH) throw new ScriptError(`Script is too long (max ${MAX_SCRIPT_LENGTH} characters).`);
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  runtime.setMaxStackSize(1024 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + TIME_BUDGET_MS));
  const ctx = runtime.newContext();
  try {
    const setString = (name: string, value: string) => {
      const handle = ctx.newString(value);
      ctx.setProp(ctx.global, name, handle);
      handle.dispose();
    };
    setString("__BARS_JSON", JSON.stringify(candles));
    setString("__PARAMS_JSON", JSON.stringify(params ?? {}));
    setString("__CONTEXT_JSON", JSON.stringify(sandboxContext(context, candles)));
    for (const [k, v] of Object.entries(extra)) setString(k, v);
    for (const [name, fn] of Object.entries(host)) {
      const handle = ctx.newFunction(name, (arg) => ctx.newString(fn(String(ctx.getString(arg)))));
      ctx.setProp(ctx.global, name, handle);
      handle.dispose();
    }
    evalOrThrow(ctx, PRELUDE + DECIDE, "prelude.js");
    // The script runs inside its own function so it may reuse any name (even "close"),
    // and on the same first line so error line numbers match the editor.
    evalOrThrow(
      ctx,
      `(function () {${code}\n;globalThis.__onBar = typeof onBar === "function" ? onBar : undefined;` +
        `globalThis.__onAlert = typeof onAlert === "function" ? onAlert : undefined;\n})();`,
      "script.js",
    );
    return String(evalOrThrow(ctx, runner, "runner.js"));
  } finally {
    ctx.dispose();
    runtime.dispose();
  }
}

/** Runs onBar over every candle. */
/**
 * The host side of the script's `position`: the shared trade simulation, stepped bar by bar with
 * what the script wanted, under the bot's settings (stop / target, protect profits, Deriv's limit,
 * trading hours). Money doesn't change which trades happen, so the risk figures here are nominal.
 */
function simHost(candles: Candle[], params: Record<string, number>, context: ScriptContext): (arg: string) => string {
  const m = context.multiplier ?? 0;
  const hours = context.hours ?? null;
  const sim = createPositionSim(candles, atrSeries(candles), {
    initialBalance: context.account && context.account.equity > 0 ? context.account.equity : 10_000,
    riskPercent: 1,
    costPercent: 0,
    atrMult: params.atr_mult ?? 2,
    rr: params.rr ?? 0,
    stopCap: m > 0 ? (price) => price / m : undefined,
    trail: context.trail ?? null,
    canOpen: hours ? (epoch) => inTradingHours(hours, new Date(epoch * 1000)) : undefined,
  });
  let next = 2;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return (arg) => {
    const [i, want, prev, stop, target, restart] = JSON.parse(arg) as unknown[];
    // Only the runner steps it, once per bar and in order; anything else just reads the state.
    if (i === next && next < candles.length) {
      const price = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
      sim.step(next, Math.sign(num(want)), Math.sign(num(prev)), { stop: price(stop), target: price(target), restart: restart === true });
      next++;
    }
    return JSON.stringify({ p: sim.position(), x: sim.lastExit() });
  };
}

export function runScript(
  qjs: QuickJSWASMModule,
  code: string,
  candles: Candle[],
  params: Record<string, number>,
  context: ScriptContext = BACKTEST_CONTEXT,
): ScriptRun {
  const out = JSON.parse(inSandbox(qjs, code, candles, params, context, RUNNER, {}, { __sim: simHost(candles, params, context) })) as {
    p: string;
    levels: Record<string, [number | null, number | null, number?]>;
    inputs: Record<string, number>;
    logs: string[];
    alert: boolean;
    bar: boolean;
  };
  const positions = new Int8Array(out.p.length);
  for (let i = 0; i < out.p.length; i++) positions[i] = out.p[i] === "1" ? 1 : out.p[i] === "2" ? -1 : 0;
  const levels = new Map(
    Object.entries(out.levels).map(([i, [stop, target, restart]]) => [Number(i), { stop, target, restart: restart === 1 }]),
  );
  return { positions, levels, inputs: out.inputs, logs: out.logs, hasOnAlert: out.alert, hasOnBar: out.bar };
}

/** Runs onAlert(alert) for a TradingView alert, with the latest candles for context. */
export async function runScriptAlert(
  code: string,
  candles: Candle[],
  params: Record<string, number>,
  context: ScriptContext,
  alert: Record<string, unknown>,
): Promise<AlertDecision> {
  const qjs = await loadScriptEngine();
  const out = JSON.parse(inSandbox(qjs, code, candles, params, context, ALERT_RUNNER, { __ALERT_JSON: JSON.stringify(alert) })) as {
    d: { action?: 1 | -1 | 0; stop?: number; target?: number };
    logs: string[];
  };
  return { action: out.d.action ?? null, stop: out.d.stop ?? null, target: out.d.target ?? null, logs: out.logs };
}

/** A deterministic random-walk series used to check a script before any market data is fetched. */
export function sampleCandles(count = 300, step = 3600): Candle[] {
  let seed = 42;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let price = 1000;
  const start = 1_700_000_000;
  return Array.from({ length: count }, (_, i) => {
    const open = price;
    const close = Math.max(1, open * (1 + (rand() - 0.5) * 0.02));
    price = close;
    return {
      epoch: start + i * step,
      open,
      close,
      high: Math.max(open, close) * (1 + rand() * 0.005),
      low: Math.min(open, close) * (1 - rand() * 0.005),
    };
  });
}

/** Validates a script (syntax, onBar, return values) and reports the inputs it declares. */
export async function checkScript(code: string, params: Record<string, number> = {}): Promise<ScriptRun> {
  if (looksLikePine(code)) {
    throw new ScriptError(
      "This looks like TradingView Pine Script. Pine runs only on TradingView — use a TradingView alerts bot for it, or write the strategy in JavaScript here.",
    );
  }
  // Scripts that read higher timeframes are checked on 1-minute candles, so higher(900) etc. make sense.
  return runScript(await loadScriptEngine(), code, higherTimeframes(code).length ? sampleCandles(300, 60) : sampleCandles(), params);
}

export const SCRIPT_RISK_PARAMS = [
  { key: "atr_mult", label: "Stop (× ATR)", default: 2, grid: [2] },
  { key: "rr", label: "Reward : risk (0 = exit on signal)", default: 2, grid: [2] },
];

/**
 * Wraps a script as a StrategyDefinition so the backtester and the engine treat it like any
 * built-in strategy. positions() and levels() share one sandbox run per candle array.
 */
export async function scriptStrategy(
  code: string,
  name = "Script",
  context?: ScriptContext,
): Promise<StrategyDefinition & { run: (candles: Candle[], params: Record<string, number>) => ScriptRun }> {
  const qjs = await loadScriptEngine();
  // One sandbox run per candle array and set of settings (the backtester may try several settings).
  const runs = new WeakMap<Candle[], Map<string, ScriptRun>>();
  const run = (candles: Candle[], params: Record<string, number>) => {
    let byParams = runs.get(candles);
    if (!byParams) runs.set(candles, (byParams = new Map()));
    const key = JSON.stringify(params ?? {});
    let r = byParams.get(key);
    if (!r) {
      r = runScript(qjs, code, candles, params, context);
      byParams.set(key, r);
    }
    return r;
  };
  return {
    id: SCRIPT_STRATEGY_ID,
    name,
    style: "Custom script",
    description: "Your own JavaScript strategy.",
    params: SCRIPT_RISK_PARAMS,
    positions: (candles, params) => run(candles, params).positions,
    levels: (candles, params) => run(candles, params).levels,
    run,
  };
}
