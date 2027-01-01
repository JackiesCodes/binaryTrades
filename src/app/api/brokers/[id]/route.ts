import { NextResponse } from "next/server";
import { z } from "zod";

import { withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { deleteMetaApiAccount } from "@/lib/brokers/api/metaapi";
import { activeTrades, adjustBaseline, apiCredentials, bookOf, isApiBroker, syncApiAccount, syncDerivAccount } from "@/lib/trading/engine";
import { publicBroker } from "@/lib/trading/state";
import { forUser, log } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

/** Re-sync now (Deriv and API brokers) — MT5 bridge accounts sync themselves via the EA. */
export const POST = withUser<Ctx>(async (user, _request, { params }) => {
  const store = forUser(user.id);
  const broker = await store.brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  if (broker.kind === "deriv") await syncDerivAccount(broker);
  else if (isApiBroker(broker)) await syncApiAccount(broker);
  return NextResponse.json(publicBroker((await store.brokers.get(broker.id))!));
});

const renameSchema = z.object({ label: z.string().trim().min(1).max(40) });

/** Rename the account. */
export const PATCH = withUser<Ctx>(async (user, request, { params }) => {
  const parsed = renameSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const store = forUser(user.id);
  const broker = await store.brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  await store.brokers.update(broker.id, { label: parsed.data.label });
  return NextResponse.json(publicBroker((await store.brokers.get(broker.id))!));
});

export const DELETE = withUser<Ctx>(async (user, _request, { params }) => {
  const store = forUser(user.id);
  const broker = await store.brokers.get(params.id);
  if (!broker) return jsonError(404, "BROKER_NOT_FOUND");
  if ((await activeTrades(user.id, { broker_account_id: broker.id })).some((t) => !t.external)) {
    return jsonError(409, "CLOSE_TRADES_FIRST");
  }
  const bots = await store.bots.all({ eq: { broker_account_id: broker.id } });
  for (const bot of bots) {
    await store.bots.update(bot.id, {
      broker_account_id: null,
      status: "paused",
      paused_reason: "Broker disconnected — choose another account",
    });
  }
  for (const trade of await activeTrades(user.id, { broker_account_id: broker.id })) await store.trades.remove(trade.id);
  // Cloud MT5: remove the account at MetaApi too, so it stops running (and billing) there.
  if (broker.kind === "metaapi") {
    try {
      await deleteMetaApiAccount(apiCredentials(broker));
    } catch {
      // already gone, or the credentials can't be read: nothing more to do
    }
  }
  await store.brokers.remove(broker.id);
  await adjustBaseline(user.id, bookOf(broker), -broker.equity);
  await log("warn", `${broker.label} disconnected${bots.length ? `; ${bots.length} bot(s) paused until you choose another account` : ""}`, {
    user_id: user.id,
  });
  return NextResponse.json({ ok: true });
});
