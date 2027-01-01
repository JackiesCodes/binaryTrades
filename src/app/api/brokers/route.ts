import { NextResponse } from "next/server";
import { accountName } from "@/lib/trading/account-names";
import { z } from "zod";

import { connectApiBroker } from "@/lib/brokers/api/connect";
import { createMetaApiAccount } from "@/lib/brokers/api/metaapi";
import { derivAccounts } from "@/lib/brokers/deriv";
import { needsVerifiedEmail, withUser } from "@/lib/auth/users";
import { jsonError, zodError } from "@/lib/http";
import { encryptSecret, randomToken, sha256 } from "@/lib/secrets";
import { adjustBaseline, bookOf } from "@/lib/trading/engine";
import { publicBroker } from "@/lib/trading/state";
import { forUser, getStore, log, newId, nowIso } from "@/lib/trading/store";
import type { BrokerAccount } from "@/lib/trading/types";

export const dynamic = "force-dynamic";

const schema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("deriv"),
    label: z.string().trim().max(40).optional(),
    token: z.string().trim().min(8),
    app_id: z.string().trim().min(1).max(64),
  }),
  z.object({ kind: z.literal("mt5"), label: z.string().trim().max(40).optional() }),
  // MetaTrader 5 in the cloud: MetaApi logs in with the MT5 password; binaryTrades never stores it.
  z.object({
    kind: z.literal("metaapi"),
    label: z.string().trim().max(40).optional(),
    login: z.string().trim().min(3).max(20).regex(/^\d+$/, "MT5 login is a number"),
    password: z.string().min(4).max(64),
    server: z.string().trim().min(3).max(80),
    // Pasted tokens often pick up line breaks or spaces; a token never contains any.
    token: z.string().max(5000).transform((t) => t.replace(/\s+/g, "")).optional(),
  }),
  // MetaTrader 5 in the cloud through MetaRPC: only the API key; the MT5 terminal is connected in MetaRPC's portal.
  z.object({
    kind: z.literal("metarpc"),
    label: z.string().trim().max(40).optional(),
    key: z.string().max(400).transform((k) => k.replace(/\s+/g, "")).pipe(z.string().min(16, "Paste the whole MetaRPC API key")),
  }),
  z.object({
    kind: z.literal("oanda"),
    label: z.string().trim().max(40).optional(),
    token: z.string().trim().min(20).max(200),
    env: z.enum(["practice", "live"]),
  }),
  z.object({
    kind: z.literal("tradelocker"),
    label: z.string().trim().max(40).optional(),
    email: z.string().trim().min(3).max(200),
    password: z.string().min(1).max(200),
    server: z.string().trim().min(2).max(80),
    env: z.enum(["demo", "live"]),
  }),
  z.object({
    kind: z.enum(["binance", "bybit"]),
    label: z.string().trim().max(40).optional(),
    key: z.string().trim().min(10).max(200),
    secret: z.string().trim().min(10).max(200),
    env: z.enum(["demo", "testnet", "live"]),
  }),
]);

export const GET = withUser(async (user) => {
  const brokers = await forUser(user.id).brokers.all({ order: { field: "created_at" } });
  return NextResponse.json(brokers.map(publicBroker));
});

export const POST = withUser(async (user, request) => {
  const blocked = needsVerifiedEmail(user);
  if (blocked) return blocked;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return zodError(parsed.error);
  const input = parsed.data;
  const store = forUser(user.id);

  const base: BrokerAccount = {
    id: newId(),
    user_id: user.id,
    kind: input.kind,
    label: input.label || (input.kind === "deriv" ? "Deriv" : "Exness MT5"),
    status: "waiting",
    login: null,
    server: null,
    currency: "USD",
    balance: 0,
    equity: 0,
    is_demo: false,
    encrypted_token: null,
    app_id: null,
    bridge_key_hash: null,
    last_sync_at: null,
    error: null,
    created_at: nowIso(),
  };

  if (input.kind === "deriv") {
    let accounts;
    try {
      accounts = await derivAccounts(input.token, input.app_id);
    } catch (error) {
      return jsonError(400, "DERIV_TOKEN_REJECTED", (error as Error).message);
    }
    const active = accounts.filter((a) => a.status === "active");
    if (!active.length) return jsonError(400, "DERIV_NO_OPTIONS_ACCOUNTS");

    // One connection per Deriv Options account (demo and/or real) the token can reach.
    // A Deriv account can be connected once across the whole platform.
    const existing = new Set((await getStore().brokers.all({ eq: { kind: "deriv" } })).map((b) => b.login));
    const encrypted = encryptSecret(input.token);
    const added: BrokerAccount[] = [];
    const mine = await store.brokers.all();
    for (const a of active) {
      if (existing.has(a.account_id)) continue;
      const isDemo = a.account_type === "demo";
      const account: BrokerAccount = {
        ...base,
        id: newId(),
        label:
          (active.length === 1 && input.label) ||
          accountName({ kind: "deriv", server: null, login: a.account_id, is_demo: isDemo }, [...mine, ...added]) ||
          `Deriv ${a.account_id}`,
        status: "connected",
        login: a.account_id,
        currency: a.currency,
        balance: a.balance,
        equity: a.balance,
        is_demo: isDemo,
        encrypted_token: encrypted,
        app_id: input.app_id,
        last_sync_at: nowIso(),
      };
      await store.brokers.insert(account);
      await adjustBaseline(user.id, bookOf(account), account.equity);
      await log("info", `Deriv ${isDemo ? "demo" : "real"} account ${a.account_id} connected`, { user_id: user.id });
      added.push(account);
    }
    if (!added.length) return jsonError(409, "DERIV_ALREADY_CONNECTED");
    return NextResponse.json({ brokers: added.map(publicBroker) }, { status: 201 });
  }

  if (input.kind !== "mt5") {
    try {
      let added: BrokerAccount[];
      if (input.kind === "metaapi") {
        const creds = await createMetaApiAccount({ token: input.token || undefined, login: input.login, password: input.password, server: input.server, name: `binaryTrades ${input.login}` });
        added = await connectApiBroker(user.id, "metaapi", creds, { label: input.label, waiting: { login: input.login, server: input.server } });
      } else if (input.kind === "metarpc") {
        added = await connectApiBroker(user.id, "metarpc", { key: input.key }, { label: input.label });
      } else if (input.kind === "oanda") {
        added = await connectApiBroker(user.id, "oanda", { token: input.token, env: input.env }, { label: input.label });
      } else if (input.kind === "tradelocker") {
        added = await connectApiBroker(user.id, "tradelocker", { email: input.email, password: input.password, server: input.server, env: input.env }, { label: input.label });
      } else {
        if (input.kind === "binance" && input.env === "testnet") return jsonError(400, "INVALID_REQUEST", { env: ["Binance: choose demo or live"] });
        added = await connectApiBroker(user.id, input.kind, { key: input.key, secret: input.secret, env: input.env }, { label: input.label });
      }
      return NextResponse.json({ brokers: added.map(publicBroker) }, { status: 201 });
    } catch (error) {
      return jsonError(400, "BROKER_REJECTED", (error as Error).message);
    }
  }

  // MT5: generate a bridge key the EA will present. It is shown once, only its hash is stored.
  const bridgeKey = `bt_${randomToken(24)}`;
  const account: BrokerAccount = { ...base, bridge_key_hash: sha256(bridgeKey) };
  await store.brokers.insert(account);
  await log("info", `${account.label} added — waiting for the MT5 bridge to connect`, { user_id: user.id });
  return NextResponse.json({ broker: publicBroker(account), bridge_key: bridgeKey }, { status: 201 });
});
