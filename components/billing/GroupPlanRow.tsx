'use client';

import { ManageNavRow } from '@/components/ui/SettingsList';
import { openUnlockSheet } from '@/components/billing/UnlockSheet';
import type { GroupUnlockStatus } from '@/lib/billing';

/**
 * The group's paywall state as one row on the group settings card. Anyone in the group can
 * unlock it, so this shows for every member, not only the owner. Renders nothing for a public
 * group (never pays) or while the paywall isn't enforced for a newer group (nothing to say yet).
 */
export function GroupPlanRow({ groupId, groupName, status }: { groupId: string; groupName: string; status: GroupUnlockStatus | null }) {
  if (!status || status.unlock_source === 'public') return null;

  if (status.unlocked) {
    const paid = status.unlock_source === 'purchase' || status.unlock_source === 'credit' || status.unlock_source === 'comp';
    const early = status.unlock_source === 'grandfathered';
    if (!paid && !early) return null;
    return (
      <div className="flex w-full items-center justify-between gap-[11px] px-4 py-[13px]">
        <span className="min-w-0">
          <span className="block truncate text-[13.5px] font-bold text-ink">{paid ? 'Unlocked for good' : 'Free for good'}</span>
          <span className="mt-0.5 block truncate text-[11.5px] leading-[1.4] text-faint">
            {paid ? 'Unlimited markets and seasons' : 'An early group, so unlimited markets and seasons are on the house'}
          </span>
        </span>
      </div>
    );
  }

  return (
    <ManageNavRow
      onClick={() => openUnlockSheet({ groupId, groupName, reason: 'manage' })}
      title="Unlock this group"
      subtitle={
        <>
          <span className="font-mono tabular-nums">
            {Math.min(status.free_used, status.free_limit)} of {status.free_limit}
          </span>{' '}
          free markets used
        </>
      }
    />
  );
}
