import { atrSeries, getStrategy, STRATEGIES } from "@/lib/strategies";
import { trailStep, type TrailConfig } from "@/lib/trading/trail";
import type { Candle, StrategyDefinition } from "@/lib/strategies/types";

export interface BacktestOptions {
  initialBalance: number;
  riskPercent: number;
  /** Round-trip trading cost (spread + commission) as % of price, e.g. 0.02. */
  costPercent: number;
  /** Seconds per candle — only used to annualise the Sharpe ratio. */
  timeframe: number;
  /** Only open trades on bars in [fromIndex, toIndex). Indicators still use earlier bars. */
  fromIndex?: number;
  toIndex?: number;
  /** A fixed amount risked per trade (like a bot set to "Fixed $"); replaces riskPercent when set. */
  riskAmount?: number;
  /**
   * The furthest a stop can be from the entry at this price. Deriv multiplier trades can't lose more
   * than their stake, so they close at price ÷ multiplier away even when the stop is further: the
   * position keeps its size and its target, but stops out sooner.
   */
  stopCap?: (price: number) => number;
  /** Protect profits: move the stop to break-even and trail it behind the best price. */
  trail?: TrailConfig | null;
  /** Whether a trade may be opened on the bar starting at this epoch (e.g. a bot's trading hours). Closing is always allowed. */
  canOpen?: (epoch: number) => boolean;
}

export interface BacktestTrade {
  side: "buy" | "sell";
  entry_epoch: number;
  exit_epoch: number;
  entry: number;
  exit: number;
  pnl: number;
  r_multiple: number;
  reason: "signal" | "stop" | "target" | "end" | "trail";
  /** The trade's stop and target prices (target null when it had none). */
  stop: number;
  target: number | null;
}

export interface BacktestMetrics {
  net_profit: number;
  return_percent: number;
  max_drawdown_percent: number;
  trades: number;
  win_rate: number;
  /** null when there were no losing trades. */
  profit_factor: number | null;
  avg_r: number;
  sharpe: number;
  buy_hold_percent: number;
}

export interface BacktestResult {
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  equity: Array<{ epoch: number; equity: number }>;
}

interface OpenPosition {
  dir: 1 | -1;
  entry: number;
  stop: number;
  target: number | null;
  units: number;
  risk: number;
  entryEpoch: number;
  /** The first stop distance (1 R), the best price so far, and the trailing stop once started. */
  r: number;
  best: number;
  trailStop: number | null;
}

/**
 * Bar-by-bar simulation shared by the Strategy Lab and the live bot runner's
 * logic: a position opens at the next bar's open when the strategy's desired
 * position *changes* (edge-triggered), and closes when the desired position
 * no longer matches, or intrabar on stop / target (stop checked first —
 * the pessimistic assumption when both are touched in one bar).
 */
export function runBacktest(
  candles: Candle[],
  strategy: StrategyDefinition,
  params: Record<string, number>,
  options: BacktestOptions,
): BacktestResult {
  const from = Math.max(options.fromIndex ?? 1, 2);
  const to = Math.min(options.toIndex ?? candles.length, candles.length);
  const desired = strategy.positions(candles, params);
  const levels = strategy.levels?.(candles, params);
  const atr = atrSeries(candles);
  const atrMult = params.atr_mult ?? 2;
  const rr = params.rr ?? 0;

  const sim = createPositionSim(candles, atr, { ...options, atrMult, rr });
  const equity: Array<{ epoch: number; equity: number }> = [];
  for (let i = from; i < to; i++) {
    sim.step(i, desired[i - 1]!, desired[i - 2]!, levels?.get(i - 1));
    equity.push({ epoch: candles[i]!.epoch, equity: sim.equityAt(i) });
  }
  if (to > from) sim.closeAtEnd(to - 1);
  const trades = sim.trades;
  if (equity.length) equity[equity.length - 1]!.equity = sim.balance;

  return {
    metrics: computeMetrics(trades, equity, options, candles[from - 1]!?.close, candles[to - 1]!?.close),
    trades,
    equity: downsample(equity, 300),
  };
}

function computeMetrics(
  trades: BacktestTrade[],
  equity: Array<{ equity: number }>,
  options: BacktestOptions,
  firstPrice: number | undefined,
  lastPrice: number | undefined,
): BacktestMetrics {
  const start = options.initialBalance;
  const end = equity.length ? equity[equity.length - 1]!.equity : start;

  let peak = start;
  let maxDd = 0;
  for (const point of equity) {
    peak = Math.max(peak, point.equity);
    maxDd = Math.max(maxDd, peak > 0 ? (peak - point.equity) / peak : 0);
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -trades.filter((t) => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);

  const returns: number[] = [];
  for (let i = 1; i < equity.length; i++) {
    if (equity[i - 1]!.equity > 0) returns.push(equity[i]!.equity / equity[i - 1]!.equity - 1);
  }
  const mean = returns.reduce((s, r) => s + r, 0) / (returns.length || 1);
  const variance = returns.reduce((s, r) => s + (r - mean) ** 2, 0) / (returns.length || 1);
  const barsPerYear = (365 * 86400) / options.timeframe;
  const sharpe = variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(barsPerYear) : 0;

  return {
    net_profit: end - start,
    return_percent: ((end - start) / start) * 100,
    max_drawdown_percent: maxDd * 100,
    trades: trades.length,
    win_rate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profit_factor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? null : 0,
    avg_r: trades.length ? trades.reduce((s, t) => s + t.r_multiple, 0) / trades.length : 0,
    sharpe,
    buy_hold_percent: firstPrice && lastPrice ? ((lastPrice - firstPrice) / firstPrice) * 100 : 0,
  };
}

function downsample<T>(points: T[], max: number): T[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out: T[] = [];
  for (let i = 0; i < max - 1; i++) out.push(points[Math.floor(i * step)]!);
  out.push(points[points.length - 1]!);
  return out;
}

// ---------------------------------------------------------------------------
// Optimiser with walk-forward validation

const MIN_TRADES = 8;

/** Return per unit of drawdown; strategies with too few trades are not trusted. */
export function score(m: BacktestMetrics): number {
  if (m.trades < MIN_TRADES) return -Infinity;
  return m.return_percent / Math.max(m.max_drawdown_percent, 2);
}

function* grid(def: StrategyDefinition): Generator<Record<string, number>> {
  const specs = def.params;
  const idx: number[] = specs.map(() => 0);
  while (true) {
    yield Object.fromEntries(specs.map((s, k) => [s.key, s.grid[idx[k]!]!]));
    let k = 0;
    for (; k < specs.length; k++) {
      idx[k] = idx[k]! + 1;
      if (idx[k]! < specs[k]!.grid.length) break;
      idx[k] = 0;
    }
    if (k === specs.length) return;
  }
}

export interface OptimiseEntry {
  strategy_id: string;
  strategy_name: string;
  params: Record<string, number>;
  in_sample: BacktestMetrics;
  out_of_sample: BacktestMetrics;
  /** -Infinity (null over JSON) when there were too few trades to judge. */
  oos_score: number;
  combos_tested: number;
  /** Out-of-sample equity curve, for the chart. */
  equity: Array<{ epoch: number; equity: number }>;
}

/**
 * For each strategy: try every parameter combination on the first
 * `trainFraction` of the data ("training"), keep the 3 best, then judge
 * them only on the remaining unseen data. The leaderboard is ranked by that
 * unseen-data score, which is a far better guide to live behaviour than the
 * training score — but still no guarantee.
 */
export function optimise(
  candles: Candle[],
  options: Omit<BacktestOptions, "fromIndex" | "toIndex">,
  strategyIds?: string[],
  trainFraction = 0.7,
): OptimiseEntry[] {
  const split = Math.floor(candles.length * trainFraction);
  const defs = strategyIds?.length ? strategyIds.map((id) => getStrategy(id)!).filter(Boolean) : STRATEGIES;
  const results: OptimiseEntry[] = [];

  for (const def of defs) {
    const ranked: Array<{ params: Record<string, number>; metrics: BacktestMetrics; s: number }> = [];
    let combos = 0;
    for (const params of grid(def)) {
      combos++;
      const r = runBacktest(candles, def, params, { ...options, toIndex: split });
      ranked.push({ params, metrics: r.metrics, s: score(r.metrics) });
    }
    ranked.sort((a, b) => (b.s === a.s ? 0 : b.s - a.s));

    let best: OptimiseEntry | null = null;
    for (const candidate of ranked.slice(0, 3)) {
      const oos = runBacktest(candles, def, candidate.params, { ...options, fromIndex: split });
      const entry: OptimiseEntry = {
        strategy_id: def.id,
        strategy_name: def.name,
        params: candidate.params,
        in_sample: candidate.metrics,
        out_of_sample: oos.metrics,
        oos_score: score(oos.metrics),
        combos_tested: combos,
        equity: oos.equity,
      };
      if (!best || entry.oos_score > best.oos_score) best = entry;
    }
    if (best) results.push(best);
  }

  return results.sort((a, b) => (b.oos_score === a.oos_score ? 0 : b.oos_score - a.oos_score));
}

/** A strategy's own stop / target prices, kept only when they are on the correct side of the entry. */
export function resolveLevels(
  dir: 1 | -1,
  entry: number,
  levels: { stop: number | null; target: number | null } | undefined,
): { stop: number | null; target: number | null } {
  const stop = levels?.stop ?? null;
  const target = levels?.target ?? null;
  return {
    stop: stop !== null && (entry - stop) * dir > 0 ? stop : null,
    target: target !== null && (target - entry) * dir > 0 ? target : null,
  };
}

/** What a strategy holds on a bar, as the system sees it (stops, targets, trailing and limits applied). */
export interface SimPosition {
  side: "long" | "short";
  /** Bar the trade opened on (at its open) and the entry price. */
  entryIndex: number;
  entryPrice: number;
  stop: number;
  target: number | null;
  /** Protect profits: the trailing stop once it has started, else null. */
  trailStop: number | null;
}

export interface SimExit {
  index: number;
  side: "long" | "short";
  reason: BacktestTrade["reason"];
  price: number;
  pnl: number;
}

type SimOptions = Pick<BacktestOptions, "initialBalance" | "riskPercent" | "riskAmount" | "costPercent" | "stopCap" | "trail" | "canOpen"> & {
  atrMult: number;
  rr: number;
};

/**
 * The one set of trading rules every test, backtest and preview uses, one bar at a time: a
 * position opens at a bar's open when the wanted position changes (or on a restart), and closes on
 * a change of mind, its trailing stop, its stop or its target (in that order — the pessimistic
 * choice when a bar touches more than one). Script runs drive it bar by bar, so a script's
 * `position` is always the trade the system really holds.
 */
export function createPositionSim(candles: Candle[], atr: ArrayLike<number>, options: SimOptions) {
  let balance = options.initialBalance;
  let pos: OpenPosition | null = null;
  let entryIndex = -1;
  let lastExit: SimExit | null = null;
  const trades: BacktestTrade[] = [];

  const close = (i: number, exit: number, reason: BacktestTrade["reason"]) => {
    const p = pos!;
    const gross = (exit - p.entry) * p.dir * p.units;
    const cost = (p.units * p.entry * options.costPercent) / 100;
    const pnl = gross - cost;
    balance += pnl;
    trades.push({
      side: p.dir === 1 ? "buy" : "sell",
      entry_epoch: p.entryEpoch,
      exit_epoch: candles[i]!.epoch,
      entry: p.entry,
      exit,
      pnl,
      r_multiple: p.risk > 0 ? pnl / p.risk : 0,
      reason,
      stop: p.stop,
      target: p.target,
    });
    lastExit = { index: i, side: p.dir === 1 ? "long" : "short", reason, price: exit, pnl };
    pos = null;
  };

  return {
    trades,
    get balance() {
      return balance;
    },
    /**
     * Bar i: acts on the wanted position decided on the bar before (`want`, with `prevWant` from the
     * bar before that, and the stop / target / restart it set), then checks the bar's range.
     */
    step(i: number, want: number, prevWant: number, level: { stop: number | null; target: number | null; restart?: boolean } | undefined) {
      const bar = candles[i]!;
      const restart = want !== 0 && Boolean(level?.restart);

      if (pos && (want !== pos.dir || restart)) close(i, bar.open, "signal");

      // Like the live bot: outside its hours a fresh signal is skipped, and it doesn't enter that move late.
      if (!pos && want !== 0 && (want !== prevWant || restart) && (options.canOpen?.(bar.epoch) ?? true)) {
        const dir = want as 1 | -1;
        const own = resolveLevels(dir, bar.open, level);
        const stopDist = own.stop !== null ? Math.abs(bar.open - own.stop) : atr[i - 1]! * options.atrMult;
        if (Number.isFinite(stopDist) && stopDist > 0 && balance > 0) {
          const risk = options.riskAmount && options.riskAmount > 0 ? options.riskAmount : (balance * options.riskPercent) / 100;
          const cap = options.stopCap?.(bar.open);
          const stopAt = own.stop ?? bar.open - dir * stopDist;
          pos = {
            dir,
            entry: bar.open,
            stop: cap !== undefined && cap > 0 && Math.abs(bar.open - stopAt) > cap ? bar.open - dir * cap : stopAt,
            target: options.trail?.no_target ? null : (own.target ?? (options.rr > 0 ? bar.open + dir * options.rr * stopDist : null)),
            units: risk / stopDist,
            risk,
            entryEpoch: bar.epoch,
            r: stopDist,
            best: bar.open,
            trailStop: null,
          };
          entryIndex = i;
        }
      }

      if (pos) {
        const p: OpenPosition = pos;
        // Protect profits: the trailing stop (set from earlier candles) is checked first, as it's the
        // nearer one; a gap through it fills at the open. Then this candle's range moves it on.
        const t = options.trail
          ? trailStep(
              { side: p.dir === 1 ? "buy" : "sell", entry: p.entry, firstStop: p.entry - p.dir * p.r },
              options.trail,
              { best: p.best, stop: p.trailStop },
              { high: bar.high, low: bar.low },
            )
          : null;
        const stopHit = p.dir === 1 ? bar.low <= p.stop : bar.high >= p.stop;
        const targetHit = p.target !== null && (p.dir === 1 ? bar.high >= p.target : bar.low <= p.target);
        if (t?.hit && p.trailStop !== null) {
          const gapped = p.dir === 1 ? bar.open < p.trailStop : bar.open > p.trailStop;
          close(i, gapped ? bar.open : p.trailStop, "trail");
        } else if (stopHit) close(i, p.stop, "stop");
        else if (targetHit) close(i, p.target!, "target");
        else if (t) {
          p.best = t.best;
          p.trailStop = t.stop;
        }
      }
    },
    /** Balance plus the open trade's value at bar i's close. */
    equityAt(i: number) {
      return balance + (pos ? (candles[i]!.close - pos.entry) * pos.dir * pos.units : 0);
    },
    closeAtEnd(i: number) {
      if (pos) close(i, candles[i]!.close, "end");
    },
    /** The open position after the last step, or null. */
    position(): SimPosition | null {
      return pos
        ? { side: pos.dir === 1 ? "long" : "short", entryIndex, entryPrice: pos.entry, stop: pos.stop, target: pos.target, trailStop: pos.trailStop }
        : null;
    },
    /** The most recent closed trade, or null. */
    lastExit(): SimExit | null {
      return lastExit;
    },
  };
}
