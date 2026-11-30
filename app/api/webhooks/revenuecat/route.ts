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
 * Responses: 200 once the event is recorded (including duplicates and events
 * we ignore), so RevenueCat stops retrying. 500 only when the database call
 * itself failed, which makes RevenueCat retry (up to 5 times over ~75 min).
 */
export const dynamic = 'force-dynamic';

function authorized(header: string | null): boolean {
  const secret = process.env.REVENUECAT_WEBHOOK_AUTH;
  if (!secret || !header) return false;
  const value = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
  const a = Buffer.from(value);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: NextRequest) {
  if (!authorized(request.headers.get('authorization'))) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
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
