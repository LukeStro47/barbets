/**
 * "Seen in the Inbox" for Needs-you tasks. Pure and client-safe (no next/headers): the Inbox's
 * MarkTasksSeen writes the cookie from the browser, lib/tasks.ts reads it on the server.
 *
 * A key is the task's type plus its market, so a market moving to a new state that needs you
 * again (a called result that gets challenged: review -> vote) is a new key and alerts again.
 * The cookie only ever holds the keys of the tasks on screen at the last Inbox visit, so tasks
 * that have since finished drop out on their own and it can't grow without bound.
 */
export const SEEN_TASKS_COOKIE = 'bb_seen_tasks';
/** Fired on window after the cookie is written, so the already-mounted BottomNav can drop its dot. */
export const TASKS_SEEN_EVENT = 'bb:tasks-seen';

const TYPE_CODE = { endorse: 'e', vote: 'v', review: 'r' } as const;

export function taskKey(task: { type: 'endorse' | 'vote' | 'review'; marketId: string }): string {
  return `${TYPE_CODE[task.type]}${task.marketId}`;
}

export function parseSeenTasks(value: string | undefined | null): Set<string> {
  return new Set((value ?? '').split('.').filter(Boolean));
}

export function serializeSeenTasks(keys: Iterable<string>): string {
  return [...keys].join('.');
}
