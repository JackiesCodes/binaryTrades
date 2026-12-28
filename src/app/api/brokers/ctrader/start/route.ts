import { NextResponse } from "next/server";

import { needsVerifiedEmail, withUser } from "@/lib/auth/users";
import { ctraderAuthorizeUrl } from "@/lib/brokers/api/ctrader";
import { randomToken } from "@/lib/secrets";

export const dynamic = "force-dynamic";

/** Sends the user to cTrader to sign in and choose which accounts binaryTrades may trade. */
export const GET = withUser(async (user, request) => {
  const origin = new URL(request.url).origin;
  if (needsVerifiedEmail(user)) return NextResponse.redirect(`${origin}/dashboard/brokers?ctrader_error=${encodeURIComponent("Verify your email first")}`);
  let url: string;
  try {
    const state = randomToken(16);
    url = ctraderAuthorizeUrl(`${origin}/api/brokers/ctrader/callback`, state);
    const res = NextResponse.redirect(url);
    res.cookies.set("bt_ctrader_state", state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 600, path: "/api/brokers/ctrader" });
    return res;
  } catch (error) {
    return NextResponse.redirect(`${origin}/dashboard/brokers?ctrader_error=${encodeURIComponent((error as Error).message)}`);
  }
});
