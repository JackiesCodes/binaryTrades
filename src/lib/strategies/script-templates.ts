// Starting points for script bots, shown in the Scripts editor. Safe for the browser.

export interface ScriptTemplate {
  id: string;
  name: string;
  description: string;
  code: string;
}

export const SCRIPT_TEMPLATES: ScriptTemplate[] = [
  {
    id: "ema_cross",
    name: "EMA crossover",
    description: "Buy when the fast EMA crosses above the slow EMA, sell when it crosses below.",
    code: `// EMA crossover — always in the market, flips on each cross.
const fast = ema(close, input("fast", 20));
const slow = ema(close, input("slow", 50));

function onBar(i) {
  if (crossover(fast, slow, i)) return "buy";
  if (crossunder(fast, slow, i)) return "sell";
  // returning nothing keeps the current position
}
`,
  },
  {
    id: "rsi_reversal",
    name: "RSI reversal with trend filter",
    description: "Buy oversold dips above the 200 EMA, sell overbought rallies below it, exit when RSI is back at 50.",
    code: `// RSI reversal in the direction of the long-term trend.
const r = rsi(close, input("rsi_length", 14));
const trend = ema(close, 200);
const oversold = input("oversold", 30);

function onBar(i) {
  if (r[i] < oversold && close[i] > trend[i]) return "buy";
  if (r[i] > 100 - oversold && close[i] < trend[i]) return "sell";
  if (crossover(r, 50, i) || crossunder(r, 50, i)) return "close";
}
`,
  },
  {
    id: "breakout",
    name: "Channel breakout",
    description: "Buy a close above the highest high of the last N bars, sell a close below the lowest low.",
    code: `// Donchian-style breakout. Compare with the PREVIOUS bar's channel.
const n = input("length", 20);
const hi = highest(high, n);
const lo = lowest(low, n);

function onBar(i) {
  if (i < 1) return;
  if (close[i] > hi[i - 1]) return "buy";
  if (close[i] < lo[i - 1]) return "sell";
}
`,
  },
  {
    id: "macd",
    name: "MACD signal cross",
    description: "Buy when MACD crosses above its signal line while above zero, sell on the mirror image.",
    code: `const m = macd(close, input("fast", 12), input("slow", 26), input("signal", 9));

function onBar(i) {
  if (crossover(m.macd, m.signal, i) && m.macd[i] > 0) return "buy";
  if (crossunder(m.macd, m.signal, i) && m.macd[i] < 0) return "sell";
  if (crossunder(m.macd, m.signal, i) || crossover(m.macd, m.signal, i)) return "close";
}
`,
  },
  {
    id: "tradingview_filter",
    name: "TradingView alert filter",
    description: "Trades your TradingView alerts only when they agree with the trend here, with a stop below the recent swing.",
    code: `// Runs for every TradingView alert sent to this bot (no onBar: it never trades on its own).
// In TradingView, use the alert message shown under "TradingView setup" on the bot card.
// Every field you add to that JSON arrives in alert, e.g. alert.action, alert.price, alert.rsi.
const trend = ema(close, input("trend", 200));
const swing = input("swing_bars", 10);

function onAlert(alert, i) {
  if (alert.action === "buy" && close[i] > trend[i]) {
    return { action: "buy", stop: lowest(low, swing)[i] };
  }
  if (alert.action === "sell" && close[i] < trend[i]) {
    return { action: "sell", stop: highest(high, swing)[i] };
  }
  if (alert.action === "close") return "close";
  console.log("ignored", alert.action, "against the trend");
  // returning nothing ignores the alert
}
`,
  },
  {
    id: "managed_exit",
    name: "Breakout with own stop & time exit",
    description: "Sets its own stop and target on each entry, and closes a trade that hasn't worked within N bars.",
    code: `// Shows the script's own risk control: stop & target prices, and position.barsHeld.
const n = input("length", 20);
const hi = highest(high, n);
const lo = lowest(low, n);
const a = atr(14);
const maxBars = input("max_bars", 24);

function onBar(i) {
  if (i < n + 1) return;
  if (position.side && position.barsHeld >= maxBars) return "close";
  if (close[i] > hi[i - 1]) return { action: "buy", stop: close[i] - 1.5 * a[i], target: close[i] + 3 * a[i] };
  if (close[i] < lo[i - 1]) return { action: "sell", stop: close[i] + 1.5 * a[i], target: close[i] - 3 * a[i] };
}
`,
  },
  {
    id: "timed_trade",
    name: "Trade every candle (timed)",
    description: "Opens a trade at every candle close and closes it one candle later — e.g. every 5 minutes on M5.",
    code: `// Opens a trade at every candle close and closes it at the next one.
// On the M5 timeframe: a new trade every 5 minutes, each held for 5 minutes.
// direction: 1 = buy, -1 = sell. Set "Reward : risk" to 0 so trades close on time, not on a target.
const direction = input("direction", 1);

function onBar(i) {
  // restart: true closes the previous trade and opens a fresh one on this candle.
  return { action: direction > 0 ? "buy" : "sell", restart: true };
}
`,
  },
  {
    id: "two_candle_momentum",
    name: "Two-candle momentum (M15, one trade, $20 / $50)",
    description:
      "One bot, both directions, one trade at a time. Two closed candles the same colour with the newer body bigger: buy (bullish) or sell (bearish). A new trade only after the open one hits its stop or target. Stop 20 away, target 50 away — with the bot's risk at Fixed $20 that's the minimum 0.01 lot on gold: lose $20 or win $50.",
    code: `// Two-Candle Momentum — one bot, both directions, one trade at a time (bot timeframe: M15).
//
// On every closed candle it compares the last two closed candles:
//   • both bullish (close > open) and the newer body is bigger → BUY
//   • both bearish (close < open) and the newer body is bigger → SELL
//   • anything else (mixed colours, a doji, or the newer body not bigger) → no trade
// Body = |close − open|; wicks are ignored. The candle still forming is never used.
//
// Only ONE trade is ever open. While it runs, every new setup (buy or sell) is ignored. As soon as
// it hits its stop loss or take profit, the bot looks for the next setup in either direction.
// It never closes a trade early: each trade ends at its stop or its target (or, with the bot's
// Protect profits on, its trailing stop). It reads the real trade from \`position\`, so tests, the
// chart preview and live trading always agree.
//
// Stop and target are fixed distances from the entry: stop_distance, and stop_distance × reward_ratio.
// The money comes from the bot's Risk setting. Gold, risk "Fixed $" 20, stop_distance 20,
// reward_ratio 2.5 → 0.01 lot (the minimum): the stop loses $20, the target wins $50.
// (Other markets: pick the stop_distance where the minimum size loses $20, e.g. EUR/USD 0.01 lot →
// 0.02 = 200 pips.)
//
// direction: 0 = both ways (default), 1 = buys only, -1 = sells only.

const direction = input("direction", 0);         // 0 = both ways, one trade at a time · 1 = buys only · -1 = sells only
const stopInput = input("stop_distance", 20);    // price distance to the stop (gold: 20 → $20 at 0.01 lot)
const rewardInput = input("reward_ratio", 2.5);  // target = stop distance × this (2.5 → $20 risk : $50 reward)

// Bad settings must never stop the bot (a script error pauses it): fall back to safe values.
const stopDistance = isFinite(stopInput) && stopInput > 0 ? stopInput : 20;
const rewardRatio = isFinite(rewardInput) && rewardInput > 0 ? rewardInput : 2.5;
const wantBuys = direction >= 0;
const wantSells = direction <= 0;
if (stopDistance !== stopInput) console.log("stop_distance must be above 0 — using " + stopDistance);
if (rewardRatio !== rewardInput) console.log("reward_ratio must be above 0 — using " + rewardRatio);

function kind(k) {
  if (!isFinite(open[k]) || !isFinite(close[k])) return "none";
  return close[k] > open[k] ? "bull" : close[k] < open[k] ? "bear" : "doji";
}
const body = (k) => Math.abs(close[k] - open[k]);

function onBar(i) {
  if (i < 1) return;
  // position is the trade the system really holds — closed by its stop, target, trailing stop or
  // Deriv's limit exactly as live, in tests and on the chart. Live, it's the trade at the broker.
  const open = position.side === "long" ? "buy" : position.side === "short" ? "sell" : null;

  const k1 = kind(i - 1);
  const k2 = kind(i);
  const b1 = body(i - 1);
  const b2 = body(i);
  let signal = null;
  let reason = "";
  if (k1 === "bull" && k2 === "bull" && b2 > b1) signal = "buy";
  else if (k1 === "bear" && k2 === "bear" && b2 > b1) signal = "sell";
  else if (k1 === "doji" || k2 === "doji") reason = "a doji";
  else if (k1 !== k2) reason = "mixed colours";
  else reason = "candle 2 body not bigger";

  if (signal === "buy" && !wantBuys) { reason = "buy signal, but this bot only sells"; signal = null; }
  if (signal === "sell" && !wantSells) { reason = "sell signal, but this bot only buys"; signal = null; }
  if (signal && open) {
    reason = signal + " signal, but a " + open + " is still open (one trade at a time: waits for it to close)";
    signal = null;
  }
  if (signal && !canOpen(i)) { reason = signal + " signal, but outside the bot's trading hours"; signal = null; }

  if (live && i === bars.length - 1) {
    console.log(
      new Date(time[i] * 1000).toISOString() + " · candle 1 " + k1 + " body " + b1.toFixed(5) + " · candle 2 " + k2 + " body " + b2.toFixed(5) +
        " · " + (signal ? signal.toUpperCase() : "NO TRADE (" + reason + ")"),
    );
  }

  if (signal) {
    const entry = close[i]; // the next candle opens here (live: the current price)
    const dir = signal === "buy" ? 1 : -1;
    const stop = entry - dir * stopDistance;
    const target = entry + dir * stopDistance * rewardRatio;
    if (!(stop > 0) || !(target > 0)) return open ? undefined : "close"; // distance too big for this price
    if (live && i === bars.length - 1) console.log("  stop " + stop.toFixed(5) + " · target " + target.toFixed(5));
    // restart: a fresh trade even when the last one in this direction just ended.
    return { action: signal, stop, target, restart: true };
  }
  // Keep an open trade exactly as it is (the system closes it at its stop or target); otherwise stay flat.
  return open || "close";
}
`,
  },
  {
    id: "two_candle_avg_move",
    name: "Two-candle momentum · average-move stop & target",
    description:
      "Same entries as Two-candle momentum (two same-colour candles, the newer body bigger), one trade at a time, both directions. Stop and target are both set from the average % the two candles moved from open to close: target that % in the trade's direction, stop that % against it. With the bot's risk at Fixed $20, a stop loses $20 and a target wins $20. Optional: opposite = 1 trades against the signal; min_move skips setups whose stop is closer than that %.",
    code: `// Two-Candle Momentum · Average-Move Stop & Target — one bot, both directions, one trade at a time.
//
// Entry (same as Two-Candle Momentum), on every closed candle:
//   • the last two closed candles are both bullish (close > open) and the newer body is bigger → BUY
//   • both bearish (close < open) and the newer body is bigger → SELL
//   • anything else (mixed colours, a doji, or the newer body not bigger) → no trade
//
// Stop and target come from those two candles:
//   move %   = (close − open) ÷ open × 100, for each of the two candles
//   average  = (move % of candle 1 + move % of candle 2) ÷ 2
//   BUY:  target = entry × (1 + average %)   stop = entry × (1 − average %)
//   SELL: target = entry × (1 − average %)   stop = entry × (1 + average %)
// e.g. candles +0.0407% and +0.0677% → average 0.0542%; BUY at 7,388.0 → target 7,392.0, stop 7,384.0.
//
// The bot's Risk setting decides the money: with "Fixed $" 20 every stop loses $20 and every
// target wins $20 (stop and target are the same distance). Bigger candles → wider stop and target,
// smaller size; smaller candles → tighter, bigger size. Risk per trade stays the same.
//
// Only ONE trade is ever open; new setups are ignored until it closes at its stop or target.
// tp_multiple / sl_multiple scale the average (1 = exactly the average; 2 = twice as far).
// direction: 0 = both ways (default), 1 = buys only, -1 = sells only.
// opposite: 1 = trade AGAINST the signal (two bullish candles → SELL, two bearish → BUY); 0 = normal.
//   Stop and target stay the same distances, just on the other side.
// min_move: skip setups whose stop would be closer than this % from the entry (0 = never skip).
//   e.g. 0.3 on Volatility 100: a stop needs room of at least 0.3% of the price.

const direction = input("direction", 0);       // 0 = both ways · 1 = buys only · -1 = sells only
const tpInput = input("tp_multiple", 1);       // target = average move × this
const slInput = input("sl_multiple", 1);       // stop = average move × this
const opposite = input("opposite", 0);         // 1 = trade against the signal
const minMove = input("min_move", 0);          // skip when the stop is closer than this %

// Bad settings must never stop the bot (a script error pauses it): fall back to safe values.
const tpMultiple = isFinite(tpInput) && tpInput > 0 ? tpInput : 1;
const slMultiple = isFinite(slInput) && slInput > 0 ? slInput : 1;
const wantBuys = direction >= 0;
const wantSells = direction <= 0;
if (tpMultiple !== tpInput) console.log("tp_multiple must be above 0 — using " + tpMultiple);
if (slMultiple !== slInput) console.log("sl_multiple must be above 0 — using " + slMultiple);

function kind(k) {
  if (!isFinite(open[k]) || !isFinite(close[k])) return "none";
  return close[k] > open[k] ? "bull" : close[k] < open[k] ? "bear" : "doji";
}
const body = (k) => Math.abs(close[k] - open[k]);
/** How far a candle moved from its open to its close, in % of the open (always positive). */
const movePct = (k) => (Math.abs(close[k] - open[k]) / open[k]) * 100;

function onBar(i) {
  if (i < 1) return;
  // position is the trade the system really holds (stops, targets and limits applied, live: the broker's).
  const open_ = position.side === "long" ? "buy" : position.side === "short" ? "sell" : null;

  const k1 = kind(i - 1);
  const k2 = kind(i);
  let signal = null;
  let reason = "";
  if (k1 === "bull" && k2 === "bull" && body(i) > body(i - 1)) signal = "buy";
  else if (k1 === "bear" && k2 === "bear" && body(i) > body(i - 1)) signal = "sell";
  else if (k1 === "doji" || k2 === "doji") reason = "a doji";
  else if (k1 !== k2) reason = "mixed colours";
  else reason = "candle 2 body not bigger";
  if (signal && opposite === 1) signal = signal === "buy" ? "sell" : "buy"; // opposite entry

  if (signal === "buy" && !wantBuys) { reason = "buy signal, but this bot only sells"; signal = null; }
  if (signal === "sell" && !wantSells) { reason = "sell signal, but this bot only buys"; signal = null; }
  if (signal && open_) { reason = signal + " signal, but a " + open_ + " is still open (one trade at a time)"; signal = null; }
  if (signal && !canOpen(i)) { reason = signal + " signal, but outside the bot's trading hours"; signal = null; }

  const m1 = movePct(i - 1);
  const m2 = movePct(i);
  const avg = (m1 + m2) / 2;
  if (signal && isFinite(minMove) && minMove > 0 && avg * slMultiple < minMove) {
    reason = signal + " signal, but the stop would be closer than " + minMove + "%"; signal = null;
  }
  const latest = live && i === bars.length - 1;
  if (latest) {
    console.log(
      new Date(time[i] * 1000).toISOString() + " · candle 1 " + k1 + " " + m1.toFixed(4) + "% · candle 2 " + k2 + " " + m2.toFixed(4) +
        "% · average " + avg.toFixed(4) + "% · " + (signal ? signal.toUpperCase() : "NO TRADE (" + reason + ")"),
    );
  }

  if (signal) {
    const entry = close[i]; // the next candle opens here (live: the current price)
    const dir = signal === "buy" ? 1 : -1;
    const target = entry * (1 + (dir * avg * tpMultiple) / 100);
    const stop = entry * (1 - (dir * avg * slMultiple) / 100);
    if (!(stop > 0) || !(target > 0) || stop === entry || target === entry) return open_ || "close";
    if (latest) console.log("  entry " + entry.toFixed(5) + " · stop " + stop.toFixed(5) + " · target " + target.toFixed(5));
    // restart: a fresh trade even when the last one in this direction just ended.
    return { action: signal, stop, target, restart: true };
  }
  // Keep an open trade as it is (the system closes it at its stop or target); otherwise stay flat.
  return open_ || "close";
}
`,
  },
  {
    id: "trend_stack",
    name: "Trend stack: 4H → 15m → 1m",
    description:
      "Trades 1-minute candles only when the 4H and 15m trends agree (higher highs and lows, or lower highs and lows). Enters after two 1m candles in that direction, closes at a small profit, opens again, and closes when the 15m or 4H stops agreeing. Run it on 1m candles.",
    code: `// Trend stack — 4H and 15m trend agree → trade the 1m.
// Trend = swing structure: up when the last two swing highs AND lows are higher (HH + HL),
// down when they're both lower (LH + LL), otherwise no trend.
// Run on 1-minute candles. Sizes: with risk "Fixed $5" and the $5 stop below, gold trades 0.01 lot.

const swing4h = input("swing_4h", 5);    // 4H candles each side of a swing high / low
const swing15 = input("swing_15m", 3);   // 15m candles each side of a swing high / low
const profit = input("profit", 1);       // close at this price move (gold 0.01 lot: $1 move = $1)
const spread = input("spread", 0.2);     // buys close at the bid, so their target adds the spread
const stopMove = input("stop", 5);       // safety stop (price move); none of your rules used one

const h4 = higher(14400);   // 4-hour candles
const m15 = higher(900);    // 15-minute candles

// Trend after each higher-timeframe candle closed (a swing point counts once k candles after it).
function trendOf(h, k) {
  const t = new Array(h.close.length).fill(0);
  const highs = [], lows = [];
  for (let i = 0; i < h.close.length; i++) {
    const j = i - k;
    if (j >= k) {
      let isHigh = true, isLow = true;
      for (let x = j - k; x <= j + k; x++) {
        if (x === j) continue;
        if (h.high[x] >= h.high[j]) isHigh = false;
        if (h.low[x] <= h.low[j]) isLow = false;
      }
      if (isHigh) highs.push(h.high[j]);
      if (isLow) lows.push(h.low[j]);
    }
    if (highs.length >= 2 && lows.length >= 2) {
      const h1 = highs[highs.length - 2], h2 = highs[highs.length - 1];
      const l1 = lows[lows.length - 2], l2 = lows[lows.length - 1];
      if (h2 > h1 && l2 > l1) t[i] = 1;        // HH + HL: up
      else if (h2 < h1 && l2 < l1) t[i] = -1;  // LH + LL: down
    }
  }
  return t;
}
const trend4h = trendOf(h4, swing4h);
const trend15 = trendOf(m15, swing15);
const at = (t, h, i) => (h.at(i) >= 0 ? t[h.at(i)] : 0);

function onBar(i) {
  if (i < 1) return "close";
  const d4 = at(trend4h, h4, i), d15 = at(trend15, m15, i);
  const dir = d4 !== 0 && d4 === d15 ? d4 : 0;
  const side = position.side === "long" ? 1 : position.side === "short" ? -1 : 0;

  // In a trade: keep it while both trends agree with it, close when they don't.
  if (side !== 0) return side === dir ? (side === 1 ? "buy" : "sell") : "close";
  if (dir === 0 || !canOpen(i)) return "close";

  // Two 1m candles in the trend's direction, or straight after a profit taken in this direction.
  const two = Math.sign(close[i] - open[i]) === dir && Math.sign(close[i - 1] - open[i - 1]) === dir;
  const again = lastExit !== null && lastExit.reason === "target" && lastExit.side === (dir === 1 ? "long" : "short") && i - lastExit.index <= 2;
  if (!two && !again) return "close";

  const p = close[i];
  return dir === 1
    ? { action: "buy", stop: p - stopMove, target: p + profit + spread, restart: true }
    : { action: "sell", stop: p + stopMove, target: p - profit, restart: true };
}
`,
  },
  {
    id: "connection_test",
    name: "Connection test (tiny trades, open → close)",
    description:
      "Not a strategy — checks that a broker connection really trades (made for testing MetaRPC / MT5 cloud accounts). On every closed candle with no trade open it opens one, alternating buy and sell, with a stop and target 0.1% away, then closes it itself after 2 candles. Run it on M1 on a DEMO account with Risk at Fixed $1–5: you should see each trade appear in your MT5 app and close again. Pause it when you've seen enough.",
    code: `// Connection test — NOT a strategy. It proves the whole chain works: binaryTrades → broker → MT5.
// Use it on a DEMO account, bot timeframe M1, Risk "Fixed $" 1–5 (the broker's minimum size is used if smaller).
//
// What it does, over and over:
//   1. No trade open → opens one on the next candle: buy, then sell next time, then buy... (both sides get tested)
//      with a stop and a target stop_pct % from the entry (attached at the broker).
//   2. After hold_candles closed candles it closes the trade itself ("close"), unless the stop or target got it first.
// So within a few minutes you should see: a trade opening in your MT5 app (and on binaryTrades), its stop and
// target on it, and then the trade closing — with the result back in binaryTrades' trade history.
// Every candle it logs what it did; open the bot's log to follow along. Pause the bot when you're done.

const stopInput = input("stop_pct", 0.1);     // stop and target distance, % of the price
const holdInput = input("hold_candles", 2);   // close the test trade after this many candles

const stopPct = isFinite(stopInput) && stopInput > 0 ? stopInput : 0.1;
const hold = isFinite(holdInput) && holdInput >= 1 ? Math.round(holdInput) : 2;

function onBar(i) {
  if (i < 1) return;
  const latest = live && i === bars.length - 1;
  const side = position.side === "long" ? "buy" : position.side === "short" ? "sell" : null;

  if (side) {
    if (position.barsHeld >= hold) {
      if (latest) console.log("closing the test " + side + " after " + position.barsHeld + " candle(s)");
      return "close";
    }
    if (latest) console.log("test " + side + " open (" + position.barsHeld + "/" + hold + " candles), entry " + position.entryPrice);
    return side;
  }
  if (!canOpen(i)) {
    if (latest) console.log("outside the bot's trading hours — no test trade");
    return "close";
  }
  const action = i % 2 === 0 ? "buy" : "sell";
  const entry = close[i];
  const dir = action === "buy" ? 1 : -1;
  const stop = entry * (1 - (dir * stopPct) / 100);
  const target = entry * (1 + (dir * stopPct) / 100);
  if (latest) console.log("opening a test " + action + " near " + entry + " · stop " + stop.toFixed(5) + " · target " + target.toFixed(5));
  return { action, stop, target, restart: true };
}
`,
  },
  {
    id: "blank",
    name: "Blank script",
    description: "Start from scratch.",
    code: `// Runs once per closed candle. i is the index of that candle.
// Return "buy", "sell" or "close" — or nothing to keep the current position.

function onBar(i) {
}
`,
  },
];

export const SCRIPT_REFERENCE: Array<{ name: string; detail: string }> = [
  { name: "onBar(i)", detail: 'Required. Called for every closed candle; return "buy", "sell", "close", or nothing to hold.' },
  { name: "open high low close time", detail: "Price series (arrays). close[i] is the close of bar i. Never read beyond index i." },
  { name: "hl2 hlc3 bars", detail: "(high+low)/2, (high+low+close)/3, and bars[i] = { time, open, high, low, close }." },
  { name: 'input("name", 20)', detail: "A setting you can change per bot without editing the code." },
  { name: "sma ema rma rsi (src, n)", detail: "Moving averages and RSI. e.g. ema(close, 50)" },
  { name: "higher(seconds)", detail: "Candles of a higher timeframe, e.g. higher(900) = 15m, higher(14400) = 4H: { time, open, high, low, close, at(i) }. h.at(i) is the last one closed when bar i closed (-1 if none), e.g. h.close[h.at(i)]. Live bots download them; tests build them from the bars." },
  { name: "atr(n)", detail: "Average True Range. Stops are set from ATR(14) × the bot's stop setting." },
  { name: "highest lowest stdev change (src, n)", detail: "Rolling high / low / standard deviation / difference." },
  { name: "bollinger(src, n, mult)", detail: "{ upper, middle, lower }" },
  { name: "macd(src, 12, 26, 9)", detail: "{ macd, signal, histogram }" },
  { name: "crossover crossunder (a, b, i)", detail: "a crossed above / below b on bar i. b can be a series or a number." },
  { name: '{ action: "buy", stop, target }', detail: "Return this instead of \"buy\" to set your own stop-loss and take-profit prices for the trade." },
  { name: "onAlert(alert, i)", detail: "Optional. Runs for each TradingView alert sent to the bot; alert holds every field of the alert JSON. Return like onBar." },
  { name: '{ action, restart: true }', detail: "Close the current trade and open a fresh one now, even in the same direction (timed strategies)." },
  { name: "position", detail: "{ side: \"long\" | \"short\" | null, entryIndex, entryPrice, barsHeld, stop, target, trailStop } — the trade the system really holds (stops, targets, protect profits and limits applied; live: the broker's)." },
  { name: "lastExit", detail: "The last trade that closed: { index, side, reason: \"stop\" | \"target\" | \"trail\" | \"signal\", price, pnl } — or null." },
  { name: "account", detail: "{ broker, balance, equity, currency, is_demo } of the bot's account (a $10,000 demo in tests)." },
  { name: "brokerPosition, live", detail: "Live only: this bot's open trade at the broker ({ side, entry, size, pnl }) or null; live is false in tests." },
  { name: "protect", detail: "The bot's Protect profits setting ({ start_r, distance_r, no_target }) or null. Not needed to follow trades: position already applies it." },
  { name: "maxStopDistance(price) canOpen(i)", detail: "Deriv: the farthest a stop can be (price ÷ multiplier; Infinity elsewhere). canOpen(i): false outside the bot's trading hours." },
  { name: "console.log(...)", detail: "Shows up under Output when you test the script." },
];

/** TradingView Pine Script can't run here; spot it so we can say so clearly. */
export function looksLikePine(code: string): boolean {
  return (
    /^\s*\/\/\s*@version\s*=\s*\d/m.test(code) ||
    /^\s*(strategy|indicator|study)\s*\(/m.test(code) ||
    /\bta\.(sma|ema|rsi|crossover|crossunder|atr)\s*\(/.test(code) ||
    /\bstrategy\.(entry|close|exit)\s*\(/.test(code)
  );
}
