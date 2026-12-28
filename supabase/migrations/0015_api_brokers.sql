-- 0015: brokers binaryTrades reaches over their own APIs (MT5 in the cloud through MetaApi, cTrader,
-- OANDA, TradeLocker, Binance and Bybit futures); trades on them can be counted in units/coins.
-- Idempotent: safe to run more than once.

alter table brokers drop constraint if exists brokers_kind_check;
alter table brokers add constraint brokers_kind_check
  check (kind in ('deriv', 'mt5', 'metaapi', 'ctrader', 'oanda', 'tradelocker', 'binance', 'bybit'));
alter table trades drop constraint if exists trades_size_unit_check;
alter table trades add constraint trades_size_unit_check check (size_unit in ('lots', 'stake', 'units'));
