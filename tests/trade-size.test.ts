import { describe, expect, it } from "vitest";

import { AUTO_MULTIPLIER, roomMultiplier, tradeMultiplier, tradeSizeLabel } from "@/lib/trading/symbols";

describe("Automatic trade size on Deriv", () => {
  it("picks the highest multiplier that still leaves room for the stop (the smallest stake for the same risk)", () => {
    // Gold at 2,000: ×800 closes 2.5 away, ×100 closes 20 away.
    expect(tradeMultiplier("frxXAUUSD", AUTO_MULTIPLIER, 2000, 2)).toBe(800); // 2 ≤ 0.9 × 2.5
    expect(tradeMultiplier("frxXAUUSD", AUTO_MULTIPLIER, 2000, 5)).toBe(300); // 5 ≤ 0.9 × 6.67
    expect(tradeMultiplier("frxXAUUSD", AUTO_MULTIPLIER, 2000, 15)).toBe(100);
  });

  it("when no multiplier leaves room, uses the lowest (the most room Deriv gives)", () => {
    // Step Index at 7,386: the lowest, ×750, closes ~9.85 away — a 20 stop doesn't fit any.
    expect(tradeMultiplier("stpRNG", AUTO_MULTIPLIER, 7386, 20)).toBe(750);
    expect(tradeMultiplier("stpRNG", AUTO_MULTIPLIER, 7386, 7.8)).toBe(750);
    expect(tradeMultiplier("stpRNG", AUTO_MULTIPLIER, 7386, 1)).toBe(5500);
    expect(roomMultiplier("stpRNG", AUTO_MULTIPLIER)).toBe(750);
  });

  it("a fixed setting is kept (as Deriv allows it), and labels read plainly", () => {
    expect(tradeMultiplier("frxXAUUSD", 200, 2000, 15)).toBe(200);
    expect(tradeMultiplier("stpRNG", 100, 7386, 1)).toBe(750); // Step Index has no ×100
    expect(roomMultiplier("frxXAUUSD", 300)).toBe(300);
    expect(tradeSizeLabel(0)).toBe("Auto size");
    expect(tradeSizeLabel(750)).toBe("×750");
  });
});

describe("any market", () => {
  it("knows every market in the list (checked against Deriv)", async () => {
    const { DATA_SYMBOLS, allowedMultipliers } = await import("@/lib/trading/symbols");
    for (const d of DATA_SYMBOLS) expect(allowedMultipliers(d.value), d.value).not.toBeNull();
    // Boom / Crash 300 have their own, much lower range.
    expect(tradeMultiplier("BOOM300N", AUTO_MULTIPLIER, 3000, 20)).toBe(100);
    expect(roomMultiplier("CRASH300N", AUTO_MULTIPLIER)).toBe(20);
  });

  it("a market missing from the table uses the list Deriv gives", () => {
    const fromDeriv = [10, 25, 50];
    expect(tradeMultiplier("frxEURGBP", AUTO_MULTIPLIER, 0.85, 0.002, fromDeriv)).toBe(50); // 0.002 ≤ 0.9 × 0.85/50
    expect(tradeMultiplier("frxEURGBP", AUTO_MULTIPLIER, 0.85, 0.05, fromDeriv)).toBe(10);
    expect(roomMultiplier("frxEURGBP", AUTO_MULTIPLIER, fromDeriv)).toBe(10);
  });
});
