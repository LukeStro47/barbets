-- Its own migration: a freshly added enum value can't be referenced in the same
-- transaction that adds it (see 20260829150000_group_delete_event_type.sql).
-- Used by _apply_group_unlock() in 20261130110000_paywall_group_unlock.sql.
alter type notification_event_type add value 'group_unlocked';
