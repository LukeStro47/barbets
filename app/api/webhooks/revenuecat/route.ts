import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { reportError } from '@/lib/errorReporter';

/**
 * RevenueCat webhook. All of the logic (attribution, idempotency, refunds,
 * the founder window) lives in process_revenuecat_event() so each event is
 * one transaction; this route only authenticates and forwards.
 *
 * Auth: RevenueCat sends the Authorization header value configured in its
 * dashboard verbatim. Set it to `Bearer <REVENUECAT_WEBHOOK_AUTH>`; a bare
 * secret is accepted too.
 *
 * Both sides are normalized before comparing (trimmed, surrounding quotes and
 * a leading "Bearer " in any case stripped), because the values are pasted by
 * hand into two dashboards and a stray newline or a "Bearer " typed into the
 * Vercel value too is the likeliest way for them to differ. A 401 says which
 * check failed (`reason`), never anything about the secret itself, since the
 * first real setup failed with an opaque 401 nobody could diagnose.
 *
 * Responses: 200 once the event is recorded (including duplicates and events
 * we ignore), so RevenueCat stops retrying. 500 only when the database call
 * itself failed, which makes RevenueCat retry (up to 5 times over ~75 min).
 */
export const dynamic = 'force-dynamic';

function normalizeSecret(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^bearer\s+/i, '')
    .trim();
}

type AuthFailure = 'server_secret_not_set' | 'no_authorization_header' | 'secret_mismatch';

function checkAuth(header: string | null): AuthFailure | null {
  const secret = normalizeSecret(process.env.REVENUECAT_WEBHOOK_AUTH ?? '');
  if (!secret) return 'server_secret_not_set';
  const value = normalizeSecret(header ?? '');
  if (!value) return 'no_authorization_header';
  const a = Buffer.from(value);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b) ? null : 'secret_mismatch';
}

export async function POST(request: NextRequest) {
  const failure = checkAuth(request.headers.get('authorization'));
  if (failure) {
    return NextResponse.json({ error: 'unauthorized', reason: failure }, { status: 401 });
  }

  let event: unknown;
  try {
    const body = await request.json();
    event = body?.event;
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }
  if (typeof event !== 'object' || event === null) {
    return NextResponse.json({ error: 'missing event' }, { status: 400 });
  }

  const { data, error } = await createAdminClient().rpc('process_revenuecat_event', { p_event: event });
  if (error) {
    void reportError({
      error: new Error(`process_revenuecat_event failed: ${error.message}`),
      source: 'server',
      route: '/api/webhooks/revenuecat',
      method: 'POST',
      context: { eventType: String((event as Record<string, unknown>).type ?? '') },
    });
    return NextResponse.json({ error: 'processing failed' }, { status: 500 });
  }

  return NextResponse.json({ result: data });
}
