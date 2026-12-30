import { withUser } from "@/lib/auth/users";
import { tradesCsv } from "@/lib/export";
import { forUser, log } from "@/lib/trading/store";

export const dynamic = "force-dynamic";

/** Every trade (open, closed and refused) as a spreadsheet. */
export const GET = withUser(async (user) => {
  const store = forUser(user.id);
  const [trades, bots, brokers] = await Promise.all([store.trades.all(), store.bots.all(), store.brokers.all()]);
  await log("info", `Downloaded ${trades.length} trades as a spreadsheet`, { user_id: user.id });
  return new Response(tradesCsv(trades, bots, brokers), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="binarytrades-trades-${new Date().toISOString().slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    },
  });
});
