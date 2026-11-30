'use client';

import { useEffect } from 'react';
import { SEEN_TASKS_COOKIE, TASKS_SEEN_EVENT, serializeSeenTasks } from '@/lib/seenTasks';

/**
 * Viewing the Inbox counts as checking its Needs-you list: no tap needed. Writes every current
 * task's key (lib/seenTasks.ts) so the next render moves them out of Needs you and out of the
 * dots/badges. Deliberately doesn't refresh this page, so cards don't vanish while you read them.
 * The BottomNav dot comes from the layout, which a soft navigation doesn't re-render, so it is
 * told directly through TASKS_SEEN_EVENT.
 */
export function MarkTasksSeen({ taskKeys }: { taskKeys: string[] }) {
  const value = serializeSeenTasks(taskKeys);
  useEffect(() => {
    document.cookie = `${SEEN_TASKS_COOKIE}=${value}; path=/; max-age=31536000; samesite=lax`;
    window.dispatchEvent(new Event(TASKS_SEEN_EVENT));
  }, [value]);
  return null;
}
