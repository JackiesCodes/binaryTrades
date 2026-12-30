import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { mergePrefs, prefsPatchSchema } from "@/lib/prefs";
import { isTimeZone } from "@/lib/push-summary";
import { forUser, getSettings, log, updateSettings } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

const schema = z.object({
  daily_loss_limit: z.coerce.number().min(0).optional(),
  max_drawdown_percent: z.coerce.number().min(0).max(100).optional(),
  max_open_trades: z.coerce.number().int().min(1).max(100).optional(),
  max_trades_per_bot: z.coerce.number().int().min(1).max(10).optional(),
  default_risk_percent: z.coerce.number().min(0.1).max(5).optional(),
  /** Choices from the Settings page; merged into what's stored. */
  prefs: prefsPatchSchema.optional(),
});

export const GET = withUser(async (user) => NextResponse.json(await getSettings(user.id)));

export const PATCH = withUser(async (user, request) => {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const { prefs: prefsPatch, ...limits } = parsed.data;
  const current = await getSettings(user.id);
  const patch: Parameters<typeof updateSettings>[1] = { ...limits };

  if (prefsPatch) {
    if (prefsPatch.timezone && !isTimeZone(prefsPatch.timezone)) return jsonError(400, "INVALID_REQUEST", { timezone: ["Unknown time zone"] });
    if (prefsPatch.account_limits || (prefsPatch.dashboard_open && !["last", "demo", "real"].includes(prefsPatch.dashboard_open))) {
      const ids = new Set((await forUser(user.id).brokers.all()).map((b) => b.id));
      if (prefsPatch.account_limits) prefsPatch.account_limits = Object.fromEntries(Object.entries(prefsPatch.account_limits).filter(([id]) => ids.has(id)));
      if (prefsPatch.dashboard_open && !["last", "demo", "real"].includes(prefsPatch.dashboard_open) && !ids.has(prefsPatch.dashboard_open)) {
        return jsonError(400, "INVALID_REQUEST", { dashboard_open: ["Unknown account"] });
      }
    }
    patch.prefs = mergePrefs(current.prefs, prefsPatch);
  }

  const settings = await updateSettings(user.id, patch);
  if (Object.keys(limits).length) await log("info", "Risk Guard settings updated", { user_id: user.id, context: limits });
  if (prefsPatch) await log("info", `Settings changed: ${Object.keys(prefsPatch).join(", ")}`, { user_id: user.id });
  return NextResponse.json(settings);
});
