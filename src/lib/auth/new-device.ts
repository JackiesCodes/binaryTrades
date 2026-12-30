import "server-only";

import { createHash, randomBytes } from "node:crypto";
import type { NextResponse } from "next/server";

import { appUrl, emailEnabled, newSignInEmail, sendEmail } from "@/lib/auth/email";
import { deviceLabel } from "@/lib/push-endpoint";
import { getSettings, log, updateSettings } from "@/lib/trading/store";
import type { User } from "@/lib/trading/types";

/** Long-lived random id of this browser, so a sign-in from a new one can be noticed. */
export const DEVICE_COOKIE = "bt_dev";
const KEEP = 20;

const hash = (id: string) => createHash("sha256").update(`bt-device:${id}`).digest("base64url").slice(0, 22);

function cookieOf(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/**
 * After a successful sign-in: remember this browser, and email the user when it's one not seen
 * before (if they want that). The very first browser recorded never emails, so turning this on
 * for existing accounts doesn't send everyone an email. Never throws.
 */
export async function noteSignIn(
  request: Request,
  response: NextResponse,
  user: User,
  opts: { email?: (to: string, subject: string, html: string) => Promise<void> } = {},
): Promise<{ isNew: boolean; emailed: boolean }> {
  try {
    let id = cookieOf(request, DEVICE_COOKIE);
    if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) id = randomBytes(18).toString("base64url");
    response.cookies.set(DEVICE_COOKIE, id, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 2 * 365 * 86_400 });

    const settings = await getSettings(user.id);
    const known = settings.marks.devices ?? [];
    const h = hash(id);
    if (known.includes(h)) return { isNew: false, emailed: false };
    await updateSettings(user.id, { marks: { ...settings.marks, devices: [h, ...known].slice(0, KEEP) } });
    if (!known.length) return { isNew: true, emailed: false };

    const label = deviceLabel(request.headers.get("user-agent")) ?? "a new browser";
    await log("info", `New sign-in on ${label}`, { user_id: user.id });
    const send = opts.email ?? (emailEnabled() ? sendEmail : null);
    if (!send || !settings.prefs.signin_alert || !user.email || !user.email_verified_at) return { isNew: true, emailed: false };
    const when = new Date().toLocaleString("en-GB", { timeZone: settings.prefs.timezone ?? "UTC", dateStyle: "medium", timeStyle: "short" });
    const mail = newSignInEmail(label, `${when}${settings.prefs.timezone ? "" : " UTC"}`, `${appUrl(request)}/dashboard/settings?s=security`);
    await send(user.email, mail.subject, mail.html);
    return { isNew: true, emailed: true };
  } catch (error) {
    console.warn(`[auth] sign-in note: ${(error as Error).message}`);
    return { isNew: false, emailed: false };
  }
}
