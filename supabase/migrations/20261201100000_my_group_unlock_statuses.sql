-- One row per group the caller belongs to, so app/(app)/layout.tsx can decide
-- whether BottomNav's "+" opens the create sheet or the unlock sheet without
-- one get_group_unlock_status() round trip per group. Same predicates as
-- get_group_unlock_status() (20261130110000), membership-scoped the same way.
create function get_my_group_unlock_statuses()
returns table (group_id uuid, unlocked boolean, can_create_market boolean, free_used int, free_limit int)
language sql
stable
security definer
set search_path = public
as $$
  select
    m.group_id,
    _group_is_unlocked(m.group_id),
    _group_is_unlocked(m.group_id) or _group_free_market_count(m.group_id) < c.free_market_limit,
    _group_free_market_count(m.group_id),
    c.free_market_limit
  from memberships m
  cross join app_config c
  where m.user_id = auth.uid() and m.status not in ('removed', 'left');
$$;

revoke execute on function get_my_group_unlock_statuses() from public, anon;
grant execute on function get_my_group_unlock_statuses() to authenticated;
