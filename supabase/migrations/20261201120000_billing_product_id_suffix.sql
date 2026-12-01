-- Accept a Play product id with a purchase-option suffix ('founder_pack_999:default')
-- as the plain product. Without this a real Android purchase would be logged as
-- 'ignored' and the buyer never credited. Body copied verbatim from
-- 20261130110000_paywall_group_unlock.sql (md5(prosrc) checked against production
-- on 2026-12-01) with only the v_product line changed. Same signature, so CREATE OR
-- REPLACE keeps the service_role-only grants.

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
