-- Billing tools for admin.mybarbets.com (barbets-admin), which signs in as a
-- normal user and gates on is_platform_admin(), like every other admin RPC.
-- Until now the paywall switch and comp codes were service_role only (SQL
-- editor). Adds:
--   - get_paywall_admin_state(): the switch, cutoff and group counts;
--   - set_paywall_enforced(bool): the switch, both directions;
--   - create_group_comp_code(label, max_uses, expires_at) and list_comp_codes().
--
-- Off-then-on has to be careful. _group_is_unlocked() treats every group created
-- before grandfather_cutoff as free, so moving the cutoff forward on a second
-- "on" would quietly free every group created during the first "on" period. So
-- only the FIRST enable moves the cutoff (to now). Turning off records
-- paywall_disabled_at; turning back on keeps the cutoff and stamps only the
-- groups created while the paywall was off (they were made free, so they stay
-- free). admin_enable_paywall() (20261201130000) is redefined on the same logic.

alter table app_config add column paywall_disabled_at timestamptz;

-- Internal, actor-less. Returns how many groups were stamped grandfathered.
create function _set_paywall_enforced(p_enforced boolean)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_config app_config%rowtype;
  v_now timestamptz := now();
  v_count int := 0;
begin
  select * into v_config from app_config for update;

  if p_enforced then
    if v_config.paywall_enforced then
      return 0;
    end if;

    if v_config.paywall_disabled_at is null then
      -- First switch-on: everything that exists now is grandfathered.
      update app_config set paywall_enforced = true, grandfather_cutoff = v_now;
      return grandfather_existing_groups(v_now);
    end if;

    -- Back on after a pause: groups made during the pause stay free.
    update groups
    set unlocked_at = v_now,
        unlock_source = case when is_public then 'public' else 'grandfathered' end
    where unlocked_at is null and created_at >= v_config.paywall_disabled_at;
    get diagnostics v_count = row_count;

    insert into billing_events (provider, provider_event_id, event_type, note)
    values ('system', 'grandfather:' || gen_random_uuid(), 'grandfather_run',
            format('paywall re-enabled: %s groups created since %s stamped', v_count, v_config.paywall_disabled_at));

    update app_config set paywall_enforced = true, paywall_disabled_at = null;
    return v_count;
  end if;

  if not v_config.paywall_enforced then
    return 0;
  end if;
  update app_config set paywall_enforced = false, paywall_disabled_at = v_now;
  insert into billing_events (provider, provider_event_id, event_type, note)
  values ('system', 'paywall:' || gen_random_uuid(), 'paywall_disabled', 'paywall switched off');
  return 0;
end;
$$;

-- Same signature as 20261201130000, so the service_role-only grant carries over.
create or replace function admin_enable_paywall()
returns int
language sql
security definer
set search_path = public
as $$
  select _set_paywall_enforced(true);
$$;

create function set_paywall_enforced(p_enforced boolean)
returns int
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_platform_admin() then
    raise exception 'forbidden: admin only';
  end if;
  return _set_paywall_enforced(p_enforced);
end;
$$;

create function get_paywall_admin_state()
returns table (
  paywall_enforced boolean,
  grandfather_cutoff timestamptz,
  paywall_disabled_at timestamptz,
  ever_enabled boolean,
  free_market_limit int,
  founder_pack_on_sale boolean,
  founder_pack_closes_at timestamptz,
  founder_pack_credits int,
  private_groups int,
  grandfathered_groups int,
  paid_groups int,
  comped_groups int,
  locked_groups int
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not is_platform_admin() then
    raise exception 'forbidden: admin only';
  end if;

  return query
  select
    c.paywall_enforced,
    c.grandfather_cutoff,
    c.paywall_disabled_at,
    -- The first switch-on stamps a grandfather_run row; nothing else does
    -- before then (grandfather_existing_groups is only ever run at the switch).
    exists (select 1 from billing_events e where e.event_type = 'grandfather_run'),
    c.free_market_limit,
    _founder_pack_on_sale(),
    c.founder_pack_closes_at,
    c.founder_pack_credits,
    (select count(*)::int from groups g where not g.is_public),
    (select count(*)::int from groups g where g.unlock_source = 'grandfathered'),
    (select count(*)::int from groups g where g.unlock_source in ('purchase', 'credit')),
    (select count(*)::int from groups g where g.unlock_source = 'comp'),
    (select count(*)::int from groups g where not g.is_public and not _group_is_unlocked(g.id))
  from app_config c;
end;
$$;

-- A code that unlocks one group per use. Credit codes stay SQL-editor only.
create function create_group_comp_code(p_label text, p_max_uses int default 1, p_expires_at timestamptz default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not is_platform_admin() then
    raise exception 'forbidden: admin only';
  end if;
  if p_label is null or length(trim(p_label)) = 0 then
    raise exception 'invalid_operation: give the code a label so you know who it was for';
  end if;
  if p_max_uses is null or p_max_uses < 1 or p_max_uses > 1000 then
    raise exception 'invalid_operation: uses must be between 1 and 1000';
  end if;
  if p_expires_at is not null and p_expires_at <= now() then
    raise exception 'invalid_operation: the expiry date has already passed';
  end if;
  return admin_create_comp_code(trim(p_label), p_max_uses, p_expires_at, null);
end;
$$;

create function list_comp_codes()
returns table (
  code text,
  label text,
  max_uses int,
  uses int,
  expires_at timestamptz,
  grants_credits int,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not is_platform_admin() then
    raise exception 'forbidden: admin only';
  end if;
  return query
  select c.code, c.label, c.max_uses, c.uses, c.expires_at, c.grants_credits, c.created_at
  from comp_codes c
  order by c.created_at desc;
end;
$$;

revoke execute on function _set_paywall_enforced(boolean) from public, anon, authenticated;
grant execute on function _set_paywall_enforced(boolean) to service_role;

revoke execute on function set_paywall_enforced(boolean) from public, anon;
grant execute on function set_paywall_enforced(boolean) to authenticated;
revoke execute on function get_paywall_admin_state() from public, anon;
grant execute on function get_paywall_admin_state() to authenticated;
revoke execute on function create_group_comp_code(text, int, timestamptz) from public, anon;
grant execute on function create_group_comp_code(text, int, timestamptz) to authenticated;
revoke execute on function list_comp_codes() from public, anon;
grant execute on function list_comp_codes() to authenticated;
