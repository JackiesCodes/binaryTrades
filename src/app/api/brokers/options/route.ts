import { NextResponse } from "next/server";

import { withUser } from "@/lib/auth/users";

export const dynamic = "force-dynamic";

/** Which connections the site owner has set up (no secrets, just yes/no). */
export const GET = withUser(async () =>
  NextResponse.json({
    ctrader: Boolean(process.env.CTRADER_CLIENT_ID && process.env.CTRADER_CLIENT_SECRET),
    metaapi_token: Boolean(process.env.METAAPI_TOKEN),
  }),
);
