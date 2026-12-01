-- Per-group paywall: every private group gets a small number of free markets
-- (app_config.free_market_limit, 2), after which creating a market or turning
-- seasons on needs the group to be unlocked. An unlock is a one-time $1.99
-- in-app purchase (RevenueCat consumable `group_unlock_199`), a redeemed
-- founder-pack credit (`founder_pack_999`, 10 credits, sold until
-- founder_pack_closes_at), or a free comp. Nothing that affects the game
-- (tokens, odds) is ever sold. See ARCHITECTURE.md "Paywall & billing".
--
-- This migration is dormant on deploy: app_config.paywall_enforced defaults to
-- false, and _group_is_unlocked() returns true for every group while it is.
-- The switch is a data flip (paywall_enforced = true), not a deploy.
--
-- The gates themselves (create_market, create_group, update_group_settings,
-- expire_stale, get_event_recipients) are in 20261130120000.

-- ---------------------------------------------------------------------------
-- Config: one row, zero-policy. Read by definer functions only.
-- ---------------------------------------------------------------------------
create table app_config (
  id boolean primary key default true check (id),
  paywall_enforced boolean not null default false,
  -- Groups created before this instant are free forever. Dec 18 2026 00:00
  -- US Eastern (EST, UTC-5), decided by Luke on 2026-11-30.
  grandfather_cutoff timestamptz not null default '2026-12-18 05:00:00+00',
  free_market_limit int not null default 2 check (free_market_limit >= 0),
  -- Kill switch for the founder pack offer in the UI. The offer is shown only
  -- while this is true AND now() < founder_pack_closes_at, so the Dec 18 close
  -- needs no manual flip.
  founder_pack_open boolean not null default true,
  founder_pack_closes_at timestamptz not null default '2026-12-18 05:00:00+00',
  founder_pack_credits int not null default 10 check (founder_pack_credits > 0)
);
insert into app_config default values;
alter table app_config enable row level security;

-- ---------------------------------------------------------------------------
-- Group unlock state
-- ---------------------------------------------------------------------------
alter table groups
  add column unlocked_at timestamptz,
  add column unlock_source text check (unlock_source in ('purchase', 'credit', 'grandfathered', 'comp', 'public')),
  -- Forces the paywall on for this one group regardless of paywall_enforced
  -- and the grandfather cutoff. Service-role only (there is no client write
  -- path to groups at all). Exists for three things: integration tests (which
  -- run against production locally and must never flip the global switch),
  -- Luke trying the paywall before the switch, and giving App Review a group
  -- where the $1.99 unlock is reachable.
  add column paywall_preview boolean not null default false,
  add constraint groups_unlock_source_pairs check ((unlocked_at is null) = (unlock_source is null));

-- ---------------------------------------------------------------------------
-- Credits (founder pack, credit comp codes). Account-level, never expire.
-- ---------------------------------------------------------------------------
create table unlock_credits (
  user_id uuid primary key references users (id) on delete cascade,
  balance int not null default 0 check (balance >= 0)
);
alter table unlock_credits enable row level security;

-- ---------------------------------------------------------------------------
-- billing_events: append-only log of every money-or-unlock-relevant fact.
-- provider_event_id is the idempotency key:
--   txn:<store transaction id>   a store purchase (webhook and client claim converge here)
--   refund:<store transaction id>
--   rc:<revenuecat event id>     a webhook event that changed nothing (logged, deduped)
--   credit:<uuid> / comp:... / admin:<uuid> / grandfather:<group id>
-- FKs are on delete set null so payment records outlive the account/group.
-- ---------------------------------------------------------------------------
create table billing_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('revenuecat', 'comp', 'system')),
  provider_event_id text unique,
  event_type text not null,
  user_id uuid references users (id) on delete set null,
  group_id uuid references groups (id) on delete set null,
  product text,
  amount_cents int,
  currency text,
  credits int,
  environment text,
  -- Set when a human should look at this row (refund of already-spent
  -- credits, a purchase we couldn't attribute to a group, ...).
  needs_review boolean not null default false,
  note text,
  raw jsonb,
  created_at timestamptz not null default now()
);
create index billing_events_group_idx on billing_events (group_id);
create index billing_events_user_idx on billing_events (user_id);
create index billing_events_review_idx on billing_events (created_at) where needs_review;
alter table billing_events enable row level security;

-- ---------------------------------------------------------------------------
-- Comp codes. NEVER SOLD OR TRADED FOR MONEY: an unlock obtained for money
-- outside in-app purchase would break App Store / Play policy. Codes are a
-- free courtesy for partners (bars, campus orgs). Generated by
-- admin_create_comp_code(); a code either unlocks one group per use, or
-- (grants_credits not null) adds credits to the redeemer's account.
-- ---------------------------------------------------------------------------
create table comp_codes (
  code text primary key check (code = upper(code)),
  label text not null,
  max_uses int not null default 1 check (max_uses >= 1),
  uses int not null default 0 check (uses >= 0),
  expires_at timestamptz,
  grants_credits int check (grants_credits is null or grants_credits >= 1),
  created_at timestamptz not null default now()
);
comment on table comp_codes is 'Free comp codes for partners. Never sell or trade codes for money: that would be an unlock outside in-app purchase and a store-policy violation.';
alter table comp_codes enable row level security;

create table comp_redemptions (
  id uuid primary key default gen_random_uuid(),
  code text not null references comp_codes (code) on delete cascade,
  group_id uuid references groups (id) on delete set null,
  user_id uuid references users (id) on delete set null,
  created_at timestamptz not null default now()
);
-- One use of a group code per group; one use of a credit code per user.
create unique index comp_redemptions_code_group on comp_redemptions (code, group_id) where group_id is not null;
create unique index comp_redemptions_code_user_credit on comp_redemptions (code, user_id) where group_id is null and user_id is not null;
alter table comp_redemptions enable row level security;

-- Same shape and reasoning as invite_code_attempts (20260813130000): one row per
-- user, only misses count, a miss never raises (a RAISE would roll back the
-- increment).
create table comp_code_attempts (
  user_id uuid primary key references users (id) on delete cascade,
  miss_count int not null default 0,
  window_ends_at timestamptz not null
);
alter table comp_code_attempts enable row level security;

-- ---------------------------------------------------------------------------
-- Read helpers
-- ---------------------------------------------------------------------------

-- Markets that use up a free slot: everything except a market voided with no
-- bets on it (an unsponsored pending_sponsor market expiring after 24h, or a
-- creator voiding a mistake before anyone bet). pending_sponsor counts while
-- pending. System markets live only in public groups, which never reach here.
create function _group_free_market_count(p_group_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int
  from markets m
  where m.group_id = p_group_id
    and not (m.status = 'voided' and not exists (select 1 from bets b where b.market_id = m.id));
$$;

create function _group_is_unlocked(p_group_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select g.unlocked_at is not null
        or g.is_public
        or (not g.paywall_preview and (not c.paywall_enforced or g.created_at < c.grandfather_cutoff))
    from groups g cross join app_config c
    where g.id = p_group_id
  ), false);
$$;

-- What a brand-new group would get from _group_is_unlocked() at this instant.
-- create_group() needs it before the row exists.
create function _new_group_would_be_unlocked()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not c.paywall_enforced or now() < c.grandfather_cutoff from app_config c;
$$;

create function _founder_pack_on_sale()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select c.founder_pack_open and now() < c.founder_pack_closes_at from app_config c;
$$;

-- ---------------------------------------------------------------------------
-- Internal, actor-less mutators (service_role only)
-- ---------------------------------------------------------------------------

-- Returns 'applied' | 'duplicate' | 'already_unlocked' | 'group_missing'.
-- Idempotent on p_event_id. A purchase against an already-unlocked group is
-- still logged (money was taken) and flagged for review so it can be refunded.
create function _apply_group_unlock(
  p_group_id uuid,
  p_source text,
  p_user_id uuid,
  p_event_id text,
  p_provider text default 'system',
  p_product text default null,
  p_amount_cents int default null,
  p_currency text default null,
  p_environment text default null,
  p_note text default null,
  p_raw jsonb default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_group groups%rowtype;
  v_billing_id uuid;
begin
  if p_source not in ('purchase', 'credit', 'grandfathered', 'comp', 'public') then
    raise exception 'invalid_operation: unknown unlock source %', p_source;
  end if;

  select * into v_group from groups where id = p_group_id for update;

  insert into billing_events (provider, provider_event_id, event_type, user_id, group_id, product, amount_cents, currency, environment, note, raw, needs_review)
  values (p_provider, p_event_id, 'unlock_' || p_source, p_user_id, v_group.id, p_product, p_amount_cents, p_currency, p_environment,
          coalesce(p_note, case when v_group.id is null then 'group no longer exists' end), p_raw,
          v_group.id is null and p_source = 'purchase')
  on conflict (provider_event_id) do nothing
  returning id into v_billing_id;

  if v_billing_id is null then
    return 'duplicate';
  end if;

  if v_group.id is null then
    return 'group_missing';
  end if;

  if v_group.unlocked_at is not null then
    if p_source = 'purchase' then
      update billing_events set needs_review = true, note = 'group was already unlocked (' || v_group.unlock_source || ')' where id = v_billing_id;
    end if;
    return 'already_unlocked';
  end if;

  update groups set unlocked_at = now(), unlock_source = p_source where id = p_group_id;

  if p_source in ('purchase', 'credit', 'comp') then
    perform _emit_notification_event('group_unlocked', p_group_id, null, null, p_user_id);
  end if;

  return 'applied';
end;
$$;

-- Returns 'applied' | 'duplicate'. Idempotent on p_event_id.
create function _grant_unlock_credits(
  p_user_id uuid,
  p_count int,
  p_event_id text,
  p_provider text default 'system',
  p_product text default null,
  p_amount_cents int default null,
  p_currency text default null,
  p_environment text default null,
  p_note text default null,
  p_raw jsonb default null,
  p_needs_review boolean default false
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_billing_id uuid;
begin
  if p_count is null or p_count < 1 then
    raise exception 'invalid_operation: credit count must be at least 1';
  end if;

  insert into billing_events (provider, provider_event_id, event_type, user_id, product, amount_cents, currency, credits, environment, note, raw, needs_review)
  values (p_provider, p_event_id, 'credit_grant', p_user_id, p_product, p_amount_cents, p_currency, p_count, p_environment, p_note, p_raw, p_needs_review)
  on conflict (provider_event_id) do nothing
  returning id into v_billing_id;

  if v_billing_id is null then
    return 'duplicate';
  end if;

  insert into unlock_credits (user_id, balance) values (p_user_id, p_count)
  on conflict (user_id) do update set balance = unlock_credits.balance + excluded.balance;

  return 'applied';
end;
$$;

-- A store refund of a purchase previously recorded under 'txn:<id>'.
-- Group unlock: clears the unlock (only if it came from a purchase), which
-- blocks *new* markets and turning seasons on. Nothing running is touched: no
-- market is voided, no season ends.
-- Founder pack: takes back whatever of the granted credits is still unspent;
-- a shortfall (credits already spent) is flagged needs_review, never clawed
-- back from groups.
-- Returns 'revoked' | 'credits_reversed' | 'needs_review' | 'duplicate' | 'unknown_purchase'.
create function _apply_purchase_refund(
  p_transaction_id text,
  p_raw jsonb default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_purchase billing_events%rowtype;
  v_refund_id uuid;
  v_balance int;
  v_taken int;
begin
  select * into v_purchase from billing_events where provider_event_id = 'txn:' || p_transaction_id;

  insert into billing_events (provider, provider_event_id, event_type, user_id, group_id, product, credits, raw, needs_review, note)
  values ('revenuecat', 'refund:' || p_transaction_id, 'refund', v_purchase.user_id, v_purchase.group_id, v_purchase.product,
          v_purchase.credits, p_raw, v_purchase.id is null,
          case when v_purchase.id is null then 'refund for a purchase we never recorded' end)
  on conflict (provider_event_id) do nothing
  returning id into v_refund_id;

  if v_refund_id is null then
    return 'duplicate';
  end if;
  if v_purchase.id is null then
    return 'unknown_purchase';
  end if;

  if v_purchase.event_type = 'unlock_purchase' then
    update groups set unlocked_at = null, unlock_source = null
    where id = v_purchase.group_id and unlock_source = 'purchase';
    return 'revoked';
  end if;

  if v_purchase.event_type = 'credit_grant' and v_purchase.user_id is not null then
    select balance into v_balance from unlock_credits where user_id = v_purchase.user_id for update;
    v_taken := least(coalesce(v_balance, 0), v_purchase.credits);
    if v_taken > 0 then
      update unlock_credits set balance = balance - v_taken where user_id = v_purchase.user_id;
    end if;
    if v_taken < v_purchase.credits then
      update billing_events
      set needs_review = true,
          note = format('refunded %s credits, only %s unspent, %s already used on groups', v_purchase.credits, v_taken, v_purchase.credits - v_taken)
      where id = v_refund_id;
      return 'needs_review';
    end if;
    return 'credits_reversed';
  end if;

  update billing_events set needs_review = true, note = 'refund of a purchase type with no automatic reversal' where id = v_refund_id;
  return 'needs_review';
end;
$$;

-- One verified store purchase, from either the RevenueCat webhook or the app's
-- post-purchase claim (claimStorePurchase in lib/actions/billing.ts, which
-- verifies the transaction with RevenueCat's API first). Both key on the store
-- transaction id, so whichever arrives second is a no-op.
-- Returns 'applied' | 'duplicate' | 'already_unlocked' | 'group_missing' |
-- 'unattributed' | 'unknown_product'.
create function _record_store_purchase(
  p_user_id uuid,
  p_product text,
  p_transaction_id text,
  p_group_id uuid,
  p_purchased_at timestamptz,
  p_environment text,
  p_amount_cents int,
  p_currency text,
  p_raw jsonb
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_config app_config%rowtype;
  v_late boolean;
begin
  if p_transaction_id is null or p_transaction_id = '' then
    raise exception 'invalid_operation: missing transaction id';
  end if;

  select * into v_config from app_config;

  if p_product = 'founder_pack_999' then
    if p_user_id is null or not exists (select 1 from users where id = p_user_id) then
      insert into billing_events (provider, provider_event_id, event_type, product, environment, needs_review, note, raw)
      values ('revenuecat', 'txn:' || p_transaction_id, 'unattributed', p_product, p_environment, true, 'founder pack purchase with no matching user', p_raw)
      on conflict (provider_event_id) do nothing;
      return 'unattributed';
    end if;
    -- Money was taken, so the credits are always granted. A purchase made
    -- after the window closed (product still on sale in a store by mistake)
    -- is flagged rather than refused.
    v_late := p_purchased_at is not null and p_purchased_at >= v_config.founder_pack_closes_at;
    return _grant_unlock_credits(p_user_id, v_config.founder_pack_credits, 'txn:' || p_transaction_id, 'revenuecat', p_product,
      p_amount_cents, p_currency, p_environment,
      case when v_late then 'founder pack purchased after the window closed' end, p_raw, v_late);
  end if;

  if p_product = 'group_unlock_199' then
    if p_user_id is null or p_group_id is null
       or not exists (select 1 from users where id = p_user_id)
       or not exists (select 1 from groups where id = p_group_id) then
      insert into billing_events (provider, provider_event_id, event_type, user_id, product, environment, needs_review, note, raw)
      values ('revenuecat', 'txn:' || p_transaction_id, 'unattributed',
              case when exists (select 1 from users where id = p_user_id) then p_user_id end,
              p_product, p_environment, true, 'group unlock purchase we could not attribute to a group', p_raw)
      on conflict (provider_event_id) do nothing;
      return 'unattributed';
    end if;
    return _apply_group_unlock(p_group_id, 'purchase', p_user_id, 'txn:' || p_transaction_id, 'revenuecat', p_product,
      p_amount_cents, p_currency, p_environment, null, p_raw);
  end if;

  insert into billing_events (provider, provider_event_id, event_type, user_id, product, environment, needs_review, note, raw)
  values ('revenuecat', 'txn:' || p_transaction_id, 'unknown_product',
          case when exists (select 1 from users where id = p_user_id) then p_user_id end,
          p_product, p_environment, true, 'purchase of a product this app does not know', p_raw)
  on conflict (provider_event_id) do nothing;
  return 'unknown_product';
end;
$$;

-- The webhook's whole job, in one transaction. app/api/webhooks/revenuecat
-- only checks the Authorization header and hands the `event` object here.
-- app_user_id is the Supabase user id (the app calls Purchases.logIn with it).
-- A group unlock is attributed via the `pending_unlock_group_id` subscriber
-- attribute the app sets right before the purchase; the app's own claim call
-- usually gets there first anyway (see _record_store_purchase).
create function process_revenuecat_event(p_event jsonb)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text := p_event->>'type';
  v_product text := p_event->>'product_id';
  v_txn text := coalesce(p_event->>'transaction_id', p_event->>'original_transaction_id');
  v_user_text text := p_event->>'app_user_id';
  v_group_text text := p_event #>> '{subscriber_attributes,pending_unlock_group_id,value}';
  v_user uuid;
  v_group uuid;
  v_uuid_re text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_purchased_at timestamptz;
  v_amount_cents int;
  v_logged uuid;
  v_result text;
begin
  if v_user_text ~ v_uuid_re then v_user := v_user_text::uuid; end if;
  if v_group_text ~ v_uuid_re then v_group := v_group_text::uuid; end if;
  if (p_event->>'purchased_at_ms') ~ '^\d+$' then
    v_purchased_at := to_timestamp((p_event->>'purchased_at_ms')::bigint / 1000.0);
  end if;
  if (p_event->>'price') ~ '^-?\d+(\.\d+)?$' then
    v_amount_cents := round((p_event->>'price')::numeric * 100);
  end if;

  if v_type = 'NON_RENEWING_PURCHASE' and v_product in ('founder_pack_999', 'group_unlock_199') and v_txn is not null then
    v_result := _record_store_purchase(v_user, v_product, v_txn, v_group, v_purchased_at, p_event->>'environment',
      v_amount_cents, coalesce(p_event->>'currency', 'USD'), p_event);
    if v_result = 'duplicate' then
      -- The app's claim call recorded it first, without a price. Fill that in
      -- from the webhook so revenue reporting is complete.
      update billing_events
      set amount_cents = coalesce(amount_cents, v_amount_cents),
          currency = coalesce(currency, p_event->>'currency', 'USD'),
          raw = coalesce(raw, '{}'::jsonb) || jsonb_build_object('webhook', p_event)
      where provider_event_id = 'txn:' || v_txn;
    end if;
    return v_result;
  end if;

  if v_type = 'CANCELLATION' and v_product in ('founder_pack_999', 'group_unlock_199') and v_txn is not null then
    return _apply_purchase_refund(v_txn, p_event);
  end if;

  -- Anything else (TEST, events for other products, ...) is logged once and ignored.
  insert into billing_events (provider, provider_event_id, event_type, user_id, product, environment, raw)
  values ('revenuecat', 'rc:' || coalesce(p_event->>'id', gen_random_uuid()::text), 'ignored:' || coalesce(v_type, 'unknown'),
          case when exists (select 1 from users where id = v_user) then v_user end,
          v_product, p_event->>'environment', p_event)
  on conflict (provider_event_id) do nothing
  returning id into v_logged;
  return case when v_logged is null then 'duplicate' else 'ignored' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Authenticated wrappers
-- ---------------------------------------------------------------------------

-- Any member (not removed/left) may spend one of their own credits on a group.
create function redeem_unlock_credit(p_group_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_balance int;
begin
  perform 1 from memberships where group_id = p_group_id and user_id = v_user_id and status not in ('removed', 'left');
  if not found then
    raise exception 'not_found: group not found';
  end if;

  if _group_is_unlocked(p_group_id) then
    raise exception 'invalid_operation: this group is already unlocked';
  end if;

  select balance into v_balance from unlock_credits where user_id = v_user_id for update;
  if coalesce(v_balance, 0) < 1 then
    raise exception 'invalid_operation: you don''t have any unlock credits';
  end if;

  update unlock_credits set balance = balance - 1 where user_id = v_user_id;
  perform _apply_group_unlock(p_group_id, 'credit', v_user_id, 'credit:' || gen_random_uuid(), 'system', 'credit');
  return 'unlocked';
end;
$$;

-- Returns 'unlocked' | 'credits_granted' | 'invalid_code'. A wrong code does
-- not raise (see comp_code_attempts); everything that needs a real code does.
create function redeem_comp_code(p_group_id uuid, p_code text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_code comp_codes%rowtype;
  v_row comp_code_attempts%rowtype;
  v_wait int;
begin
  perform 1 from memberships where group_id = p_group_id and user_id = v_user_id and status not in ('removed', 'left');
  if not found then
    raise exception 'not_found: group not found';
  end if;

  select * into v_row from comp_code_attempts where user_id = v_user_id;
  if v_row.user_id is not null and v_row.window_ends_at > now() and v_row.miss_count >= 10 then
    v_wait := greatest(1, ceil(extract(epoch from (v_row.window_ends_at - now())) / 60))::int;
    raise exception 'invalid_operation: too many code tries, wait % minute% and try again', v_wait, case when v_wait = 1 then '' else 's' end;
  end if;

  select * into v_code from comp_codes where code = upper(trim(coalesce(p_code, ''))) for update;
  if v_code.code is null then
    insert into comp_code_attempts (user_id, miss_count, window_ends_at)
    values (v_user_id, 1, now() + interval '1 hour')
    on conflict (user_id) do update set
      miss_count = case when comp_code_attempts.window_ends_at > now() then comp_code_attempts.miss_count + 1 else 1 end,
      window_ends_at = case when comp_code_attempts.window_ends_at > now() then comp_code_attempts.window_ends_at else now() + interval '1 hour' end;
    return 'invalid_code';
  end if;

  if v_code.expires_at is not null and v_code.expires_at <= now() then
    raise exception 'invalid_operation: this code has expired';
  end if;
  if v_code.uses >= v_code.max_uses then
    raise exception 'invalid_operation: this code has already been used';
  end if;

  if v_code.grants_credits is not null then
    if exists (select 1 from comp_redemptions where code = v_code.code and user_id = v_user_id and group_id is null) then
      raise exception 'invalid_operation: you''ve already used this code';
    end if;
    update comp_codes set uses = uses + 1 where code = v_code.code;
    insert into comp_redemptions (code, group_id, user_id) values (v_code.code, null, v_user_id);
    perform _grant_unlock_credits(v_user_id, v_code.grants_credits, 'comp:' || v_code.code || ':user:' || v_user_id, 'comp', 'comp_code', null, null, null, v_code.label);
    return 'credits_granted';
  end if;

  if _group_is_unlocked(p_group_id) then
    raise exception 'invalid_operation: this group is already unlocked';
  end if;

  update comp_codes set uses = uses + 1 where code = v_code.code;
  insert into comp_redemptions (code, group_id, user_id) values (v_code.code, p_group_id, v_user_id);
  perform _apply_group_unlock(p_group_id, 'comp', v_user_id, 'comp:' || v_code.code || ':group:' || p_group_id, 'comp', 'comp_code', null, null, null, v_code.label);
  return 'unlocked';
end;
$$;

-- Everything the UI needs about one group's paywall state, for a member.
create function get_group_unlock_status(p_group_id uuid)
returns table (
  unlocked boolean,
  unlock_source text,
  free_used int,
  free_limit int,
  can_create_market boolean,
  credits int,
  founder_pack_on_sale boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_group groups%rowtype;
  v_config app_config%rowtype;
  v_unlocked boolean;
  v_used int;
begin
  perform 1 from memberships where group_id = p_group_id and user_id = v_user_id and status not in ('removed', 'left');
  if not found then
    raise exception 'not_found: group not found';
  end if;

  select * into v_group from groups where id = p_group_id;
  select * into v_config from app_config;
  v_unlocked := _group_is_unlocked(p_group_id);
  v_used := _group_free_market_count(p_group_id);

  return query select
    v_unlocked,
    coalesce(v_group.unlock_source, case
      when v_group.is_public then 'public'
      when not v_group.paywall_preview and v_group.created_at < v_config.grandfather_cutoff then 'grandfathered'
    end),
    v_used,
    v_config.free_market_limit,
    v_unlocked or v_used < v_config.free_market_limit,
    coalesce((select uc.balance from unlock_credits uc where uc.user_id = v_user_id), 0),
    _founder_pack_on_sale();
end;
$$;

-- Account-level billing state for the signed-in user (founder pack banner,
-- profile). Also says whether a new group could turn seasons on right now.
create function get_billing_overview()
returns table (
  credits int,
  founder_pack_on_sale boolean,
  founder_pack_closes_at timestamptz,
  founder_pack_credits int,
  paywall_enforced boolean,
  new_group_unlocked boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    coalesce((select uc.balance from unlock_credits uc where uc.user_id = auth.uid()), 0),
    _founder_pack_on_sale(),
    c.founder_pack_closes_at,
    c.founder_pack_credits,
    c.paywall_enforced,
    _new_group_would_be_unlocked()
  from app_config c;
$$;

-- ---------------------------------------------------------------------------
-- Admin (service_role only; Luke runs these from the Supabase SQL editor)
-- ---------------------------------------------------------------------------

create function admin_comp_group(p_group_id uuid, p_note text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from groups where id = p_group_id) then
    raise exception 'not_found: group not found';
  end if;
  return _apply_group_unlock(p_group_id, 'comp', null, 'admin:' || gen_random_uuid(), 'comp', 'admin_comp', null, null, null, p_note);
end;
$$;

create function admin_grant_unlock_credits(p_user_id uuid, p_count int, p_note text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from users where id = p_user_id) then
    raise exception 'not_found: user not found';
  end if;
  return _grant_unlock_credits(p_user_id, p_count, 'admin:' || gen_random_uuid(), 'comp', 'admin_credits', null, null, null, p_note);
end;
$$;

-- BARBETS-XXXX-XXXX from the same 32-character, no-0/O/1/I alphabet as invite
-- codes (20260813140000), CSPRNG bytes from gen_random_uuid() skipping the
-- fixed version/variant bytes 6 and 8. 32^8 ~ 1.1e12, plus the per-user miss
-- limit in redeem_comp_code.
create function admin_create_comp_code(
  p_label text,
  p_max_uses int default 1,
  p_expires_at timestamptz default null,
  p_grants_credits int default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_bytes bytea;
  v_body text;
  v_code text;
  v_idx int;
begin
  if nullif(trim(coalesce(p_label, '')), '') is null then
    raise exception 'invalid_operation: give the code a label saying who it is for';
  end if;
  loop
    v_bytes := uuid_send(gen_random_uuid());
    v_body := '';
    foreach v_idx in array array[0, 1, 2, 3, 10, 11, 12, 13] loop
      v_body := v_body || substr(v_alphabet, (get_byte(v_bytes, v_idx) % 32) + 1, 1);
    end loop;
    v_code := 'BARBETS-' || substr(v_body, 1, 4) || '-' || substr(v_body, 5, 4);
    exit when not exists (select 1 from comp_codes where code = v_code);
  end loop;
  insert into comp_codes (code, label, max_uses, expires_at, grants_credits)
  values (v_code, trim(p_label), p_max_uses, p_expires_at, p_grants_credits);
  return v_code;
end;
$$;

-- Run once at the switch. Stamps every group created before the cutoff so the
-- grandfathered state is explicit and survives later config changes. Safe to
-- re-run (only touches groups not already unlocked).
create function grandfather_existing_groups(p_cutoff timestamptz default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cutoff timestamptz := coalesce(p_cutoff, (select grandfather_cutoff from app_config));
  v_count int;
begin
  update groups
  set unlocked_at = now(),
      unlock_source = case when is_public then 'public' else 'grandfathered' end
  where unlocked_at is null and (created_at < v_cutoff or is_public);
  get diagnostics v_count = row_count;

  insert into billing_events (provider, provider_event_id, event_type, note)
  values ('system', 'grandfather:' || gen_random_uuid(), 'grandfather_run', format('%s groups stamped, cutoff %s', v_count, v_cutoff));
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    '_group_free_market_count(uuid)',
    '_group_is_unlocked(uuid)',
    '_new_group_would_be_unlocked()',
    '_founder_pack_on_sale()',
    '_apply_group_unlock(uuid, text, uuid, text, text, text, int, text, text, text, jsonb)',
    '_grant_unlock_credits(uuid, int, text, text, text, int, text, text, text, jsonb, boolean)',
    '_apply_purchase_refund(text, jsonb)',
    '_record_store_purchase(uuid, text, text, uuid, timestamptz, text, int, text, jsonb)',
    'process_revenuecat_event(jsonb)',
    'admin_comp_group(uuid, text)',
    'admin_grant_unlock_credits(uuid, int, text)',
    'admin_create_comp_code(text, int, timestamptz, int)',
    'grandfather_existing_groups(timestamptz)'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;

  foreach f in array array[
    'redeem_unlock_credit(uuid)',
    'redeem_comp_code(uuid, text)',
    'get_group_unlock_status(uuid)',
    'get_billing_overview()'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end;
$$;
