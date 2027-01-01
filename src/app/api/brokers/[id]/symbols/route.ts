import { NextResponse } from "next/server";

import { withUser } from "@/lib/auth/users";
import { jsonError } from "@/lib/http";
import { brokerSymbols } from "@/lib/trading/engine";
import { forUser } from "@/lib/trading/store";
import { matchSymbol } from "@/lib/trading/symbol-match";

export const dynamic = "force-dynamic";

/**
 * The account's own market names, and which one is the market asked for (?want=XAUUSD → XAUUSDm), so bot
 * forms fill in the right name. { supported: false } for platforms that can't list them.
 */
export const GET = withUser<{ params: { id: string } }>(async (user, request, { params }) => {
  const broker = await forUser(user.id).brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  const want = new URL(request.url).searchParams.get("want")?.trim().slice(0, 40) ?? "";
  let names: string[] | null;
  try {
    names = await brokerSymbols(broker);
  } catch (error) {
    return NextResponse.json({ supported: true, error: (error as Error).message, names: [], match: null });
  }
  if (!names) return NextResponse.json({ supported: false, names: [], match: null });
  return NextResponse.json(
    { supported: true, names: names.slice(0, 3000), match: want ? matchSymbol(want, names) : null },
    { headers: { "cache-control": "private, max-age=300" } },
  );
});
