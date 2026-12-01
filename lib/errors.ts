import { notFound } from 'next/navigation';
import type { PostgrestError } from '@supabase/supabase-js';

/**
 * Every SECURITY DEFINER function in the database raises errors with a
 * `<code>: <message>` convention (see the Postgres migrations). This is the
 * single place that convention gets translated into HTTP-shaped meaning —
 * the discipline that keeps "market doesn't exist" and "market exists but
 * you're a hidden subject" indistinguishable all the way to the client.
 */
export type ActionErrorCode = 'not_found' | 'forbidden' | 'invalid_operation' | 'insufficient_balance' | 'payment_required' | 'unknown';

export class ActionError extends Error {
  code: ActionErrorCode;
  status: 404 | 403 | 402 | 422;

  constructor(code: ActionErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = code === 'not_found' ? 404 : code === 'forbidden' ? 403 : code === 'payment_required' ? 402 : 422;
  }
}

// payment_required: the group paywall (create_market past the free limit, or turning seasons on
// without an unlock). See ARCHITECTURE.md "Paywall & billing".
const KNOWN_CODES: ActionErrorCode[] = ['not_found', 'forbidden', 'invalid_operation', 'insufficient_balance', 'payment_required'];

export function toActionError(error: PostgrestError | Error | null): ActionError {
  const message = error?.message ?? 'Unknown error';
  const prefix = message.split(':')[0].trim() as ActionErrorCode;
  const code = KNOWN_CODES.includes(prefix) ? prefix : 'unknown';
  return new ActionError(code, message);
}

/**
 * Awaits a Supabase RPC call and either returns its data (unwrapped from
 * the single-row-as-array shape Postgres functions returning a row type
 * come back as) or throws an ActionError. Every server action funnels its
 * RPC call through this so error mapping never has to be repeated.
 */
export async function unwrapRpc<T>(result: { data: T | T[] | null; error: PostgrestError | null }): Promise<T> {
  if (result.error) {
    throw toActionError(result.error);
  }
  const data = Array.isArray(result.data) ? result.data[0] : result.data;
  return data as T;
}

/**
 * For Server Component reads: a query filtered by RLS that comes back
 * empty means either "doesn't exist" or "exists but hidden from you" —
 * always the same 404, never a distinguishable error. Call this instead of
 * letting an empty/null result render as a blank or generic error page.
 */
export function notFoundIfEmpty<T>(data: T | T[] | null): T {
  if (data === null || (Array.isArray(data) && data.length === 0)) {
    notFound();
  }
  return (Array.isArray(data) ? data[0] : data) as T;
}

/**
 * Next.js redacts any error thrown out of a Server Action in production —
 * the client only ever sees a generic "An error occurred" message and a
 * digest, never the real text, even for an expected business-rule
 * rejection like "betting is not open on this market". So Server Actions
 * must never let an ActionError propagate as a throw; they return one of
 * these instead, and the calling client code checks `.error` rather than
 * catching an exception.
 */
/** `code` lets a caller branch on the kind of failure without parsing copy (e.g. payment_required opens the unlock sheet). Optional, so hand-built `{ error }` results stay valid. */
export type ActionResult<T> = { data: T; error?: undefined; code?: undefined } | { data?: undefined; error: string; code?: ActionErrorCode };

/** Strips the internal `code: ` prefix (e.g. "invalid_operation: ") and capitalizes the rest, so the client shows plain human copy instead of what looks like an internal error code. Exported for the rare read path that needs the same copy without going through a Server Action (the /join/[code] page's rate-limit branch). */
export function friendlyMessage(err: ActionError): string {
  const rest = err.code === 'unknown' ? err.message : err.message.slice(err.code.length + 1).trim();
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

export async function runRpc<T>(result: { data: T | T[] | null; error: PostgrestError | null }): Promise<ActionResult<T>> {
  if (result.error) {
    const err = toActionError(result.error);
    return { error: friendlyMessage(err), code: err.code };
  }
  const data = Array.isArray(result.data) ? result.data[0] : result.data;
  return { data: data as T };
}
