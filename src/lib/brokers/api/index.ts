import { binance } from "@/lib/brokers/api/binance";
import { bybit } from "@/lib/brokers/api/bybit";
import { ctrader } from "@/lib/brokers/api/ctrader";
import { metaapi } from "@/lib/brokers/api/metaapi";
import { oanda } from "@/lib/brokers/api/oanda";
import { tradelocker } from "@/lib/brokers/api/tradelocker";
import type { ApiBrokerKind, BrokerAdapter } from "@/lib/brokers/api/types";

export * from "@/lib/brokers/api/types";

export const ADAPTERS: Record<ApiBrokerKind, BrokerAdapter> = { metaapi, ctrader, oanda, tradelocker, binance, bybit };
