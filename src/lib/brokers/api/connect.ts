import "server-only";

import { ADAPTERS, BrokerError, type ApiBrokerKind, type ApiCredentials } from "@/lib/brokers/api";
import { accountName } from "@/lib/trading/account-names";
import { adjustBaseline, bookOf, encryptCredentials } from "@/lib/trading/engine";
import { forUser, log, newId, nowIso } from "@/lib/trading/store";
import type { BrokerAccount } from "@/lib/trading/types";

/**
 * Checks the credentials with the broker and adds one binaryTrades account per trading account they
 * reach. `waiting` accounts (cloud MT5 still starting) are added without a check; the first sync fills them in.
 */
export async function connectApiBroker(
  userId: string,
  kind: ApiBrokerKind,
  creds: ApiCredentials,
  opts: { label?: string; waiting?: { login: string; server: string } } = {},
): Promise<BrokerAccount[]> {
  const api = ADAPTERS[kind];
  const store = forUser(userId);
  const mine = await store.brokers.all({ eq: { kind } });
  const everyAccount = await store.brokers.all();
  const base = {
    user_id: userId,
    kind,
    app_id: null,
    bridge_key_hash: null,
    error: null,
    created_at: nowIso(),
  } as const;

  if (opts.waiting) {
    const account: BrokerAccount = {
      ...base,
      id: newId(),
      label:
        opts.label ||
        accountName({ kind, server: opts.waiting.server, login: opts.waiting.login, is_demo: !/real|live/i.test(opts.waiting.server) }, everyAccount) ||
        `${api.name} ${opts.waiting.login}`,
      status: "waiting",
      login: opts.waiting.login,
      server: opts.waiting.server,
      currency: "USD",
      balance: 0,
      equity: 0,
      is_demo: true,
      encrypted_token: encryptCredentials(creds),
      last_sync_at: null,
      error: "Starting up in the cloud — this takes a few minutes",
    };
    await store.brokers.insert(account);
    await log("info", `${account.label} added — MetaTrader 5 is starting in the cloud`, { user_id: userId });
    return [account];
  }

  const all = api.discover ? await api.discover(creds) : [creds];
  const added: BrokerAccount[] = [];
  for (const c of all) {
    let info;
    try {
      info = await api.account(c);
    } catch (error) {
      if (all.length === 1) throw error;
      continue; // one of several accounts (e.g. an archived one) can't be read: skip it
    }
    if (mine.some((b) => b.login === info.login && b.server === info.server)) continue;
    const account: BrokerAccount = {
      ...base,
      id: newId(),
      label:
        (opts.label && all.length === 1 ? opts.label : null) ??
        accountName({ kind, server: info.server, login: info.login, is_demo: info.is_demo }, [...everyAccount, ...added]) ??
        `${api.name} ${info.login}`,
      status: "connected",
      login: info.login,
      server: info.server,
      currency: info.currency,
      balance: info.balance,
      equity: info.equity,
      is_demo: info.is_demo,
      encrypted_token: encryptCredentials(c),
      last_sync_at: nowIso(),
    };
    await store.brokers.insert(account);
    await adjustBaseline(userId, bookOf(account), account.equity);
    await log("info", `${account.label} connected`, { user_id: userId });
    added.push(account);
  }
  if (!added.length && all.length) throw new BrokerError("Already connected — this account is on your list");
  return added;
}
