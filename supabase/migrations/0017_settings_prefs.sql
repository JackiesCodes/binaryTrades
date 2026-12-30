-- 0017: Settings page. The user's choices (time zone, notifications, bot defaults, per-account
-- limits, ...) and each account's own day start / peak for per-account limits.
-- Idempotent: safe to run more than once.

alter table settings add column if not exists prefs jsonb;
alter table settings add column if not exists account_books jsonb;
alter table settings add column if not exists marks jsonb;
