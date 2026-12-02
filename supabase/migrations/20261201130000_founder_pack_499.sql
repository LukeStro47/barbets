-- Founder pack v2 (decided by Luke 2026-12-01): $4.99 for 5 credits instead of
-- $9.99 for 10, on sale until the new year (Jan 1 2027 00:00 US Eastern). The
-- store product keeps its id, founder_pack_999: Play product ids are permanent,
-- so the price was changed on the existing product. Also:
--   - get_billing_overview() gains founder_pack_purchased (the homepage card
--     hides once you've bought one) and grandfather_cutoff (receipt copy);
--   - get_my_founder_pack_purchases() backs the receipt page;
--   - process_revenuecat_event() records the price in the buyer's own currency
--     (RevenueCat's `price` is always USD, but it was stored next to the
--     purchase `currency`, so a £4.99 buyer was recorded as e.g. "6.30 GBP");
--   - admin_enable_paywall() is the one-line switch, run by hand when Luke
--     decides (not by this migration).

-- ---------------------------------------------------------------------------
-- Config
-- ---------------------------------------------------------------------------
update app_config
set founder_pack_credits = 5,
    founder_pack_closes_at = '2027-01-01 05:00:00+00';

alter table app_config
  alter column founder_pack_credits set default 5,
  alter column founder_pack_closes_at set default '2027-01-01 05:00:00+00';

-- ---------------------------------------------------------------------------
-- Webhook: price in purchased currency. Body copied verbatim from
-- 20261201120000_billing_product_id_suffix.sql with only the price lines
-- changed. Same signature, so CREATE OR REPLACE keeps the service_role grants.
-- ---------------------------------------------------------------------------
create or replace function process_revenuecat_event(p_event jsonb)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_type text := p_event->>'type';
  -- Google Play's one-time products with purchase options can come through as
  -- '<product id>:<purchase option id>' (e.g. founder_pack_999:default). Only the
  -- part before the colon identifies our product. App Store ids never contain one.
  v_product text := split_part(p_event->>'product_id', ':', 1);
  v_txn text := coalesce(p_event->>'transaction_id', p_event->>'original_transaction_id');
  v_user_text text := p_event->>'app_user_id';
  v_group_text text := p_event #>> '{subscriber_attributes,pending_unlock_group_id,value}';
  v_user uuid;
  v_group uuid;
  v_uuid_re text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_purchased_at timestamptz;
  v_amount_cents int;
  v_currency text;
  v_logged uuid;
  v_result text;
begin
  if v_user_text ~ v_uuid_re then v_user := v_user_text::uuid; end if;
  if v_group_text ~ v_uuid_re then v_group := v_group_text::uuid; end if;
  if (p_event->>'purchased_at_ms') ~ '^\d+$' then
    v_purchased_at := to_timestamp((p_event->>'purchased_at_ms')::bigint / 1000.0);
  end if;
  -- RevenueCat's `price` is converted to USD; `price_in_purchased_currency` is
  -- what the buyer paid, in `currency`. Prefer the latter, and only label an
  -- amount with the purchase currency when it really is in that currency.
  if (p_event->>'price_in_purchased_currency') ~ '^-?\d+(\.\d+)?$' then
    v_amount_cents := round((p_event->>'price_in_purchased_currency')::numeric * 100);
    v_currency := coalesce(p_event->>'currency', 'USD');
  elsif (p_event->>'price') ~ '^-?\d+(\.\d+)?$' then
    v_amount_cents := round((p_event->>'price')::numeric * 100);
    v_currency := 'USD';
  end if;

  if v_type = 'NON_RENEWING_PURCHASE' and v_product in ('founder_pack_999', 'group_unlock_199') and v_txn is not null then
    v_result := _record_store_purchase(v_user, v_product, v_txn, v_group, v_purchased_at, p_event->>'environment',
      v_amount_cents, v_currency, p_event);
    if v_result = 'duplicate' then
      -- The app's claim call recorded it first, without a price. Fill that in
      -- from the webhook so revenue reporting (and the receipt) is complete.
      update billing_events
      set amount_cents = coalesce(amount_cents, v_amount_cents),
          currency = coalesce(currency, v_currency),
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
-- The caller's founder pack purchases (receipt page). A purchase is a
-- 'credit_grant' row for founder_pack_999 keyed txn:<id>; a refund of it is a
-- separate refund:<id> row, so a refunded pack is reported as such rather than
-- hidden. Comp-code and admin credit grants are not purchases and are left out.
-- ---------------------------------------------------------------------------
create function _founder_pack_purchases(p_user_id uuid)
returns table (
  purchased_at timestamptz,
  credits int,
  amount_cents int,
  currency text,
  refunded boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    e.created_at,
    e.credits,
    e.amount_cents,
    e.currency,
    exists (
      select 1 from billing_events r
      where r.provider_event_id = 'refund:' || substr(e.provider_event_id, 5)
    )
  from billing_events e
  where e.user_id = p_user_id
    and e.event_type = 'credit_grant'
    and e.product = 'founder_pack_999'
    and e.provider_event_id like 'txn:%'
  order by e.created_at desc;
$$;

create function get_my_founder_pack_purchases()
returns table (
  purchased_at timestamptz,
  credits int,
  amount_cents int,
  currency text,
  refunded boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select * from _founder_pack_purchases(auth.uid());
$$;

-- ---------------------------------------------------------------------------
-- get_billing_overview(): two new columns. The return type changes, so the
-- old function has to be dropped first (CREATE OR REPLACE can't change it).
-- ---------------------------------------------------------------------------
drop function get_billing_overview();

create function get_billing_overview()
returns table (
  credits int,
  founder_pack_on_sale boolean,
  founder_pack_closes_at timestamptz,
  founder_pack_credits int,
  paywall_enforced boolean,
  new_group_unlocked boolean,
  founder_pack_purchased boolean,
  grandfather_cutoff timestamptz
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
    _new_group_would_be_unlocked(),
    exists (select 1 from _founder_pack_purchases(auth.uid()) p where not p.refunded),
    c.grandfather_cutoff
  from app_config c;
$$;

-- ---------------------------------------------------------------------------
-- The switch. Run by hand from the SQL editor: select admin_enable_paywall();
-- Every group that exists at that instant is grandfathered (free for good),
-- and every group created after it starts on the free tier. Returns how many
-- groups were stamped. Safe to re-run: a second run moves the cutoff forward
-- to the new now(), grandfathering groups made in between, so don't re-run it
-- casually once the paywall has been live.
-- ---------------------------------------------------------------------------
create function admin_enable_paywall()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
begin
  update app_config set paywall_enforced = true, grandfather_cutoff = v_now;
  return grandfather_existing_groups(v_now);
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function _founder_pack_purchases(uuid) from public, anon, authenticated;
grant execute on function _founder_pack_purchases(uuid) to service_role;

revoke execute on function admin_enable_paywall() from public, anon, authenticated;
grant execute on function admin_enable_paywall() to service_role;

revoke execute on function get_my_founder_pack_purchases() from public, anon;
grant execute on function get_my_founder_pack_purchases() to authenticated;

revoke execute on function get_billing_overview() from public, anon;
grant execute on function get_billing_overview() to authenticated;
