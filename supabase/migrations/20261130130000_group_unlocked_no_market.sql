-- group_unlocked is a group-level event with no market, like the other group
-- events in this list. Without this, _apply_group_unlock()'s notification
-- insert fails the check and rolls back the whole unlock. Same list as
-- 20260828130000_public_group_pipeline_notifications.sql plus group_unlocked.
alter table notification_events drop constraint notification_events_market_events_have_market;
alter table notification_events add constraint notification_events_market_events_have_market check (
  event_type in (
    'season_ended', 'betting_opened', 'member_joined', 'group_deletion_scheduled', 'group_deletion_canceled',
    'group_titles_updated', 'season_betting_opened', 'group_deletion_scheduled_inactivity', 'admin_broadcast',
    'weekend_nudge', 'group_deletion_notice_14d', 'group_deletion_notice_7d', 'group_deletion_notice_1d',
    'assigned_group_moderator', 'system_markets_opened', 'group_unlocked'
  )
  or market_id is not null
);
