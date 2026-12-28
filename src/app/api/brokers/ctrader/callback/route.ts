import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { withUser } from "@/lib/auth/users";
import { connectApiBroker } from "@/lib/brokers/api/connect";
import { ctraderToken } from "@/lib/brokers/api/ctrader";

export const dynamic = "force-dynamic";

/** cTrader sends the user back here with a one-time code; swap it for tokens and add their accounts. */
export const GET = withUser(async (user, request) => {
  const url = new URL(request.url);
  const back = (q: string) => {
    const res = NextResponse.redirect(`${url.origin}/dashboard/brokers?${q}`);
    res.cookies.delete({ name: "bt_ctrader_state", path: "/api/brokers/ctrader" });
    return res;
  };
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expected = cookies().get("bt_ctrader_state")?.value;
  if (url.searchParams.get("error")) return back(`ctrader_error=${encodeURIComponent("cTrader sign-in was cancelled")}`);
  if (!code || !state || !expected || state !== expected) return back(`ctrader_error=${encodeURIComponent("cTrader sign-in expired — try again")}`);
  try {
    const tokens = await ctraderToken({ code, redirectUri: `${url.origin}/api/brokers/ctrader/callback` });
    const added = await connectApiBroker(user.id, "ctrader", tokens);
    return back(`ctrader=${added.length}`);
  } catch (error) {
    return back(`ctrader_error=${encodeURIComponent((error as Error).message.slice(0, 200))}`);
  }
});
