import { BrokerError } from "@/lib/brokers/api/types";

/**
 * Trade size from the money at risk: size × (money per 1 size unit per 1.0 price move) × stop distance = risk.
 * Rounded DOWN to the broker's step, so a trade never risks more than asked. Refused when even the
 * broker's smallest size would risk more than 1.5× the amount set (better no trade than a big surprise).
 */
export function sizeFromRisk(input: {
  riskMoney: number;
  stopDistance: number;
  /** Profit or loss in the account's currency for a size of 1 when the price moves by 1.0. */
  valuePerPoint: number;
  step: number;
  min: number;
  max?: number;
}): number {
  const { riskMoney, stopDistance, valuePerPoint, step, min } = input;
  if (!(stopDistance > 0)) throw new BrokerError("The stop is at the entry price, so the trade can't be sized");
  if (!(valuePerPoint > 0) || !(riskMoney > 0)) throw new BrokerError("Could not work out the trade size for this market");
  const raw = riskMoney / (stopDistance * valuePerPoint);
  let size = roundToStep(raw, step, "down");
  const max = input.max && input.max > 0 ? input.max : Infinity;
  if (size > max) size = roundToStep(max, step, "down");
  if (size < min) {
    const minRisk = min * stopDistance * valuePerPoint;
    if (minRisk > riskMoney * 1.5) {
      throw new BrokerError(
        `The smallest size this market allows (${min}) would risk ${minRisk.toFixed(2)}, more than 1.5× the ${riskMoney.toFixed(2)} set. Raise the risk or use a closer stop.`,
      );
    }
    size = min;
  }
  return size;
}

export function roundToStep(value: number, step: number, mode: "down" | "nearest" = "nearest"): number {
  if (!(step > 0)) return value;
  const n = value / step;
  const k = mode === "down" ? Math.floor(n + 1e-9) : Math.round(n);
  const decimals = Math.max(0, Math.min(12, Math.ceil(-Math.log10(step) - 1e-9)));
  return Number((k * step).toFixed(decimals));
}

/** Price text with the market's decimals (brokers refuse prices with too many). */
export function priceText(price: number, decimals: number): string {
  return price.toFixed(Math.max(0, Math.min(12, decimals)));
}

/** Decimals of a step like 0.001 → 3. */
export function decimalsOf(step: number): number {
  if (!(step > 0)) return 8;
  return Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
}
