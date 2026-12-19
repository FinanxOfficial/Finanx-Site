-- Manual and assistant order tickets: more order types, time in force and a
-- source tag so the app can tell engine orders from hand-placed ones.
alter table public.trade_proposals drop constraint if exists trade_proposals_order_type_check;
alter table public.trade_proposals add constraint trade_proposals_order_type_check
  check (order_type in ('market', 'limit', 'stop', 'stop_limit'));
alter table public.trade_proposals add column if not exists trigger_price numeric;
alter table public.trade_proposals add column if not exists time_in_force text not null default 'day';
alter table public.trade_proposals add column if not exists source text not null default 'engine';
alter table public.trade_proposals drop constraint if exists trade_proposals_tif_check;
alter table public.trade_proposals add constraint trade_proposals_tif_check check (time_in_force in ('day', 'gtc'));
alter table public.trade_proposals drop constraint if exists trade_proposals_source_check;
alter table public.trade_proposals add constraint trade_proposals_source_check check (source in ('engine', 'manual', 'assistant'));
