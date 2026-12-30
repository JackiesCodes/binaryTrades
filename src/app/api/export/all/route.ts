import { withUser } from "@/lib/auth/users";
import { exportAll } from "@/lib/export";
import { forUser, getSettings, getStore, log } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

/** Everything about the account as one JSON file (logs: the last 90 days). No secrets. */
export const GET = withUser(async (user) => {
  const store = forUser(user.id);
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const [full, settings, brokers, bots, trades, logs, devices] = await Promise.all([
    getStore().users.get(user.id),
    getSettings(user.id),
    store.brokers.all(),
    store.bots.all(),
    store.trades.all(),
    store.logs.all({ since: { field: "created_at", value: since } }),
    getStore().push_devices.all({ eq: { user_id: user.id } }).catch(() => []),
  ]);
  if (!full) return new Response("Not found", { status: 404 });
  await log("info", "Downloaded all account data", { user_id: user.id });
  const body = JSON.stringify(exportAll({ user: full, settings, brokers, bots, trades, logs, devices }), null, 2);
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="binarytrades-data-${new Date().toISOString().slice(0, 10)}.json"`,
      "cache-control": "no-store",
    },
  });
});
