import { describe, expect, it } from "vitest";

import { limitFix } from "@/lib/brokers/deriv";

describe("Deriv stop loss / take profit limits", () => {
  it("brings the stop loss within the limit Deriv names (stake minus its commission)", () => {
    const fix = limitFix({ stop_loss: 7.6, take_profit: 19 }, { message: "Enter an amount equal to or lower than 7.09." });
    expect(fix?.limit_order).toEqual({ stop_loss: 7.09, take_profit: 19 });
    expect(fix?.note).toBe("Deriv allows a stop loss of at most 7.09 on this trade (asked 7.60), so it uses 7.09");
  });

  it("uses the field Deriv names, and leaves unrelated refusals alone", () => {
    expect(limitFix({ stop_loss: 5, take_profit: 80 }, { message: "Enter an amount equal to or lower than 60.00.", field: "take_profit" })?.limit_order).toEqual({ stop_loss: 5, take_profit: 60 });
    expect(limitFix({ stop_loss: 5 }, { message: "Market is closed." })).toBeNull();
    // Not lower than what was asked: not about these limits (e.g. the stake itself), so no retry.
    expect(limitFix({ stop_loss: 5 }, { message: "Enter an amount equal to or lower than 2000." })).toBeNull();
    expect(limitFix({}, { message: "Enter an amount equal to or lower than 7.09." })).toBeNull();
  });
});
