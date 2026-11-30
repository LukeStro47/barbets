import type { createClient } from '@/lib/supabase/server';

/**
 * The viewer's own +/- figure per group, everywhere it's shown about yourself (group hub balance
 * pill, all-groups list, /profile, the leaderboard's tile). One rule:
 *   - Seasons on: this season only, i.e. balance minus the seed this season started you on
 *     (seasons.seed_amount, frozen at season start, so a mid-season settings edit can't move it).
 *     In intermission the latest season row is the *next* one, not started yet, so the figure is
 *     the season that just ended (the balance isn't reseeded until the next one starts). A
 *     member sitting the season out (dormant) has no stake in it, so 0.
 *   - Seasons off: one continuous history, so the all-time net (membership_ledger_net).
 */
export async function getYourNets(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  groupIds: string[]
): Promise<Map<string, { net: number; scope: 'season' | 'all_time' }>> {
  const nets = new Map<string, { net: number; scope: 'season' | 'all_time' }>();
  if (groupIds.length === 0) return nets;

  const [{ data: allTimeRows }, { data: settingsRows }, { data: membershipRows }, { data: seasonRows }] = await Promise.all([
    supabase.from('membership_ledger_net').select('group_id, net').eq('user_id', userId).in('group_id', groupIds),
    supabase.from('group_settings').select('group_id, seasons_enabled, seed_amount').in('group_id', groupIds),
    supabase.from('memberships').select('group_id, balance, status').eq('user_id', userId).in('group_id', groupIds).in('status', ['active', 'dormant']),
    supabase.from('seasons').select('group_id, number, status, seed_amount').in('group_id', groupIds).neq('status', 'intermission'),
  ]);

  const settingsByGroup = new Map((settingsRows ?? []).map((s) => [s.group_id, s]));
  const membershipByGroup = new Map((membershipRows ?? []).map((m) => [m.group_id, m]));
  const latestStartedSeason = new Map<string, { number: number; status: string; seed_amount: number | null }>();
  for (const s of seasonRows ?? []) {
    const prev = latestStartedSeason.get(s.group_id);
    if (!prev || s.number > prev.number) latestStartedSeason.set(s.group_id, s);
  }

  for (const groupId of groupIds) {
    const settings = settingsByGroup.get(groupId);
    const season = latestStartedSeason.get(groupId);
    if (settings?.seasons_enabled && season) {
      const membership = membershipByGroup.get(groupId);
      const seed = season.seed_amount ?? settings.seed_amount ?? 0;
      const net = membership && membership.status === 'active' ? Number(membership.balance) - seed : 0;
      nets.set(groupId, { net, scope: 'season' });
    } else {
      const row = (allTimeRows ?? []).find((r) => r.group_id === groupId);
      nets.set(groupId, { net: Number(row?.net ?? 0), scope: 'all_time' });
    }
  }
  return nets;
}
