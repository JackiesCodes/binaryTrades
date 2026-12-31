import { NextResponse } from "next/server";

import { withUser } from "@/lib/auth/users";
import { jsonError } from "@/lib/http";
import { stopBot } from "@/lib/trading/engine";
import { forUser } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

/** Stop one bot: pause it and close its open trades. Other bots are not touched. */
export const POST = withUser<{ params: { id: string } }>(async (user, _request, { params }) => {
  const bot = await forUser(user.id).bots.get(params.id);
  if (!bot) return jsonError(404, "BOT_NOT_FOUND");
  return NextResponse.json(await stopBot(bot));
});
