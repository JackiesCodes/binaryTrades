-- 0016: MetaTrader 5 in the cloud through MetaRPC (mrpc.pro), next to MetaApi.
-- Idempotent: safe to run more than once.

alter table brokers drop constraint if exists brokers_kind_check;
alter table brokers add constraint brokers_kind_check
  check (kind in ('deriv', 'mt5', 'metaapi', 'metarpc', 'ctrader', 'oanda', 'tradelocker', 'binance', 'bybit'));
