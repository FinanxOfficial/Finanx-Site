-- Finanx cloud: profiles, cross-device preferences, watchlists, broker
-- connections and a deliberately small offline cache pack.
--
-- Every user-owned table uses row level security. Broker secrets have no
-- client policy at all: only the service role used by the broker Edge
-- Function may read them.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text,
  display_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint profiles_username_shape check (username is null or username ~ '^[a-z0-9_]{3,24}$')
);

create unique index if not exists profiles_username_lower_idx
  on public.profiles (lower(username)) where username is not null;

create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  preferences jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint user_settings_size check (pg_column_size(preferences) <= 262144)
);

create table if not exists public.watchlist (
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, symbol),
  constraint watchlist_symbol_shape check (symbol ~ '^[A-Z0-9.^-]{1,16}$')
);

create table if not exists public.broker_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null check (provider in ('trading212', 'alpaca', 'interactive_brokers', 'other')),
  environment text not null default 'live' check (environment in ('live', 'paper')),
  label text not null default 'Broker',
  status text not null default 'connected' check (status in ('connected', 'error', 'revoked')),
  scopes text[] not null default '{}'::text[],
  autotrade_mode text not null default 'off' check (autotrade_mode in ('off', 'ask', 'full')),
  risk jsonb not null default '{"maxOrder":200,"maxDailyTrades":2,"stopLossPct":8,"minConfidence":60,"minScore":68}'::jsonb,
  account_summary jsonb not null default '{}'::jsonb,
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, provider, environment)
);

create index if not exists broker_connections_user_idx on public.broker_connections (user_id);

create table if not exists public.broker_secrets (
  connection_id uuid primary key references public.broker_connections(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  encrypted_payload text not null,
  iv text not null,
  key_version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.broker_positions (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references public.broker_connections(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null,
  name text,
  quantity numeric not null default 0,
  avg_price numeric,
  current_price numeric,
  market_value numeric,
  unrealized_pl numeric,
  currency text not null default 'USD',
  updated_at timestamptz not null default now(),
  unique (connection_id, symbol)
);

create index if not exists broker_positions_user_idx on public.broker_positions (user_id);

create table if not exists public.trade_proposals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  connection_id uuid references public.broker_connections(id) on delete set null,
  symbol text not null,
  side text not null check (side in ('buy', 'sell')),
  quantity numeric not null check (quantity > 0),
  order_type text not null default 'market' check (order_type in ('market', 'limit')),
  limit_price numeric,
  stop_price numeric,
  take_profit numeric,
  time_horizon integer not null default 21,
  confidence numeric,
  score numeric,
  forecast21 numeric,
  sector text,
  label text,
  rationale text not null default '',
  ai_review jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'submitted', 'filled', 'rejected', 'failed', 'expired')),
  broker_order_id text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  executed_at timestamptz
);

create index if not exists trade_proposals_user_status_idx on public.trade_proposals (user_id, status, created_at desc);

create table if not exists public.cache_packs (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null default 'watchlist',
  data jsonb not null default '[]'::jsonb,
  bytes integer not null default 0 check (bytes >= 0 and bytes <= 200000),
  updated_at timestamptz not null default now(),
  primary key (user_id, key),
  constraint cache_packs_size check (pg_column_size(data) <= 220000)
);

create or replace function public.finanx_touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before update on public.profiles
for each row execute function public.finanx_touch_updated_at();

drop trigger if exists settings_touch on public.user_settings;
create trigger settings_touch before update on public.user_settings
for each row execute function public.finanx_touch_updated_at();

drop trigger if exists connections_touch on public.broker_connections;
create trigger connections_touch before update on public.broker_connections
for each row execute function public.finanx_touch_updated_at();

drop trigger if exists secrets_touch on public.broker_secrets;
create trigger secrets_touch before update on public.broker_secrets
for each row execute function public.finanx_touch_updated_at();

drop trigger if exists proposals_touch on public.trade_proposals;
create trigger proposals_touch before update on public.trade_proposals
for each row execute function public.finanx_touch_updated_at();

-- Create a profile for every new auth user without blocking the signup if the
-- email prefix is already taken as a username.
create or replace function public.finanx_handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  base_name text;
  chosen text;
  candidate text;
  suffix text;
begin
  base_name := lower(regexp_replace(split_part(coalesce(new.email, 'user'), '@', 1), '[^a-zA-Z0-9_]+', '', 'g'));
  if length(base_name) < 3 then base_name := 'investor'; end if;
  -- Honour the username typed at sign up when it is safe, otherwise derive one.
  chosen := lower(coalesce(new.raw_user_meta_data->>'username', ''));
  if chosen ~ '^[a-z0-9_]{3,24}$' then
    base_name := chosen;
  end if;
  candidate := left(base_name, 24);
  suffix := substr(replace(new.id::text, '-', ''), 1, 4);
  if exists (select 1 from public.profiles where lower(username) = lower(candidate)) then
    candidate := left(base_name, 19) || '_' || suffix;
  end if;
  insert into public.profiles (id, username)
  values (new.id, candidate)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists finanx_new_user_profile on auth.users;
create trigger finanx_new_user_profile after insert on auth.users
for each row execute function public.finanx_handle_new_user();

alter table public.profiles enable row level security;
alter table public.user_settings enable row level security;
alter table public.watchlist enable row level security;
alter table public.broker_connections enable row level security;
alter table public.broker_secrets enable row level security;
alter table public.broker_positions enable row level security;
alter table public.trade_proposals enable row level security;
alter table public.cache_packs enable row level security;

-- Profiles: a person can read and edit only their own row.
drop policy if exists profiles_read_own on public.profiles;
create policy profiles_read_own on public.profiles for select using (auth.uid() = id);
drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);

drop policy if exists settings_all_own on public.user_settings;
create policy settings_all_own on public.user_settings for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists watchlist_all_own on public.watchlist;
create policy watchlist_all_own on public.watchlist for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists connections_read_own on public.broker_connections;
create policy connections_read_own on public.broker_connections for select using (auth.uid() = user_id);

drop policy if exists positions_read_own on public.broker_positions;
create policy positions_read_own on public.broker_positions for select using (auth.uid() = user_id);

-- Proposals can be created by their owner and removed while still pending.
-- Status transitions and order submission happen only in the Edge Function.
drop policy if exists proposals_read_own on public.trade_proposals;
create policy proposals_read_own on public.trade_proposals for select using (auth.uid() = user_id);
drop policy if exists proposals_insert_own on public.trade_proposals;
create policy proposals_insert_own on public.trade_proposals for insert with check (auth.uid() = user_id and status = 'pending');
drop policy if exists proposals_delete_own on public.trade_proposals;
create policy proposals_delete_own on public.trade_proposals for delete using (auth.uid() = user_id and status = 'pending');

drop policy if exists cache_packs_all_own on public.cache_packs;
create policy cache_packs_all_own on public.cache_packs for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- No policies are created on broker_secrets. RLS therefore denies every anon
-- and authenticated request; only the service role can read the ciphertext.
