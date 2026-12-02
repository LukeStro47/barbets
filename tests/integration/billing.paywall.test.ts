import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTestUsers, cleanupTestUsers, backdate, adminClient, type TestUser } from './helpers/testUsers';
import { setupGroup, createMarket, type GroupRow } from './helpers/scenarios';

/**
 * The per-group paywall (20261130110000/20261130120000). Every gated group here uses
 * paywall: 'preview' (groups.paywall_preview), which forces the paywall on for that one group.
 * Nothing in this file touches app_config: a local run can target production, and flipping the
 * global switch would gate every real group mid-run.
 */

const FOUNDER = 'founder_pack_999';
const UNLOCK = 'group_unlock_199';

function txnId(label: string) {
  return `test-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function rcEvent(overrides: Record<string, unknown>) {
  return {
    id: `evt-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    type: 'NON_RENEWING_PURCHASE',
    environment: 'SANDBOX',
    purchased_at_ms: Date.now(),
    price: 1.99,
    currency: 'USD',
    ...overrides,
  };
}

async function processEvent(event: Record<string, unknown>): Promise<string> {
  const { data, error } = await adminClient.rpc('process_revenuecat_event', { p_event: event });
  if (error) throw new Error(`process_revenuecat_event: ${error.message}`);
  return data as string;
}

async function credits(userId: string): Promise<number> {
  const { data } = await adminClient.from('unlock_credits').select('balance').eq('user_id', userId).maybeSingle();
  return data?.balance ?? 0;
}

async function appConfig() {
  const { data, error } = await adminClient.from('app_config').select('founder_pack_credits, grandfather_cutoff').single();
  if (error) throw error;
  return data as { founder_pack_credits: number; grandfather_cutoff: string };
}

async function groupRow(groupId: string) {
  const { data, error } = await adminClient.from('groups').select('unlocked_at, unlock_source').eq('id', groupId).single();
  if (error) throw error;
  return data as { unlocked_at: string | null; unlock_source: string | null };
}

async function tryCreateMarket(user: TestUser, groupId: string) {
  return user.client.rpc('create_market', {
    p_group_id: groupId,
    p_title: `Paywall market ${Date.now()}`,
    p_description: 'paywall test',
    p_market_type: 'yes_no',
    p_closes_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

async function enableSeasons(owner: TestUser, groupId: string) {
  return owner.client.rpc('update_group_settings', {
    p_group_id: groupId,
    p_seed_amount: 1000,
    p_seasons_enabled: true,
    p_season_length: 'manual',
    p_timezone: 'UTC',
    p_betting_enabled: true,
    p_accepting_members: true,
  });
}

describe('group paywall', () => {
  let users: Record<string, TestUser>;

  beforeAll(async () => {
    users = await createTestUsers('pay', ['owner', 'a', 'b', 'out']);
  });

  afterAll(async () => {
    await cleanupTestUsers(users);
  });

  describe('free market limit', () => {
    let group: GroupRow;

    beforeAll(async () => {
      group = await setupGroup(users.owner, [users.a, users.b], { paywall: 'preview' });
    });

    test('two free markets (pending_sponsor counts while pending), the third is payment_required', async () => {
      const m1 = await createMarket(users.a, group.id);
      const m2 = await createMarket(users.b, group.id);
      expect(m1.status).toBe('pending_sponsor');
      expect(m2.status).toBe('pending_sponsor');

      const { error } = await tryCreateMarket(users.owner, group.id);
      expect(error?.message).toMatch(/^payment_required:/);
    });

    test('status reports used/limit and can_create_market=false; a non-member gets not_found', async () => {
      const { data, error } = await users.a.client.rpc('get_group_unlock_status', { p_group_id: group.id });
      expect(error).toBeNull();
      const s = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
      expect(s).toMatchObject({ unlocked: false, unlock_source: null, free_used: 2, free_limit: 2, can_create_market: false, credits: 0 });

      const { error: outErr } = await users.out.client.rpc('get_group_unlock_status', { p_group_id: group.id });
      expect(outErr?.message).toMatch(/^not_found:/);
    });

    test('an unsponsored market that expires (voided, no bets) frees its slot', async () => {
      const { data: rows } = await adminClient.from('markets').select('id').eq('group_id', group.id).limit(1);
      await backdate('markets', 'id', rows![0].id, 'created_at', 25);
      const { error: sweepErr } = await adminClient.rpc('expire_stale');
      expect(sweepErr).toBeNull();
      const { data: m } = await adminClient.from('markets').select('status').eq('id', rows![0].id).single();
      expect(m!.status).toBe('voided');

      const { error } = await tryCreateMarket(users.owner, group.id);
      expect(error).toBeNull();
      const { error: again } = await tryCreateMarket(users.owner, group.id);
      expect(again?.message).toMatch(/^payment_required:/);
    });

    test("get_my_group_unlock_statuses lists only the caller's groups, with the same verdict", async () => {
      const { data, error } = await users.a.client.rpc('get_my_group_unlock_statuses');
      expect(error).toBeNull();
      const rows = data as { group_id: string; unlocked: boolean; can_create_market: boolean; free_used: number; free_limit: number }[];
      expect(rows.find((r) => r.group_id === group.id)).toMatchObject({ unlocked: false, can_create_market: false, free_used: 2, free_limit: 2 });

      const { data: outRows } = await users.out.client.rpc('get_my_group_unlock_statuses');
      expect((outRows as { group_id: string }[]).some((r) => r.group_id === group.id)).toBe(false);
    });

    test('turning seasons on is payment_required too', async () => {
      const { error } = await enableSeasons(users.owner, group.id);
      expect(error?.message).toMatch(/^payment_required:/);
    });
  });

  test('a group outside preview created before the grandfather cutoff is never gated', async () => {
    // Locked (no unlocked_at) but not in preview: only the global switch and cutoff decide, and a
    // group older than the cutoff is free whether or not the target project has the paywall on
    // (admin_enable_paywall() may or may not have been run there).
    const group = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
    const { grandfather_cutoff } = await appConfig();
    const before = new Date(new Date(grandfather_cutoff).getTime() - 86_400_000).toISOString();
    await adminClient.from('groups').update({ paywall_preview: false, created_at: before }).eq('id', group.id);
    for (let i = 0; i < 3; i++) await createMarket(users.a, group.id);
    const { data } = await adminClient.rpc('_group_is_unlocked', { p_group_id: group.id });
    expect(data).toBe(true);
  });

  test('public groups are exempt even with paywall_preview set', async () => {
    await adminClient.from('app_admins').insert({ user_id: users.owner.id });
    const { data, error } = await users.owner.client.rpc('create_public_group', {
      p_name: `Paywall Public ${Date.now()}`,
      p_category: 'generic',
      p_seed_amount: 1000,
      p_nickname: users.owner.tag,
      p_timezone: 'UTC',
    });
    expect(error).toBeNull();
    const pub = (Array.isArray(data) ? data[0] : data) as GroupRow;
    await adminClient.from('groups').update({ paywall_preview: true }).eq('id', pub.id);
    const { data: unlocked } = await adminClient.rpc('_group_is_unlocked', { p_group_id: pub.id });
    expect(unlocked).toBe(true);
    await adminClient.from('app_admins').delete().eq('user_id', users.owner.id);
  });

  describe('credits', () => {
    test('founder pack webhook grants the configured pack size exactly once per transaction', async () => {
      const { founder_pack_credits: pack } = await appConfig();
      const txn = txnId('founder');
      const before = await credits(users.a.id);
      expect(await processEvent(rcEvent({ app_user_id: users.a.id, product_id: FOUNDER, transaction_id: txn, price: 4.99 }))).toBe('applied');
      expect(await processEvent(rcEvent({ app_user_id: users.a.id, product_id: FOUNDER, transaction_id: txn, price: 4.99 }))).toBe('duplicate');
      expect(await credits(users.a.id)).toBe(before + pack);
    });

    test("the price is recorded in the buyer's own currency, not RevenueCat's USD conversion", async () => {
      const txn = txnId('founder-gbp');
      await processEvent(rcEvent({ app_user_id: users.a.id, product_id: FOUNDER, transaction_id: txn, price: 6.3, price_in_purchased_currency: 4.99, currency: 'GBP' }));
      const { data } = await adminClient.from('billing_events').select('amount_cents, currency').eq('provider_event_id', `txn:${txn}`).single();
      expect(data).toEqual({ amount_cents: 499, currency: 'GBP' });

      // Without price_in_purchased_currency, `price` is USD and is labelled as such.
      const txn2 = txnId('founder-usd-only');
      await processEvent(rcEvent({ app_user_id: users.a.id, product_id: FOUNDER, transaction_id: txn2, price: 6.3, currency: 'GBP' }));
      const { data: d2 } = await adminClient.from('billing_events').select('amount_cents, currency').eq('provider_event_id', `txn:${txn2}`).single();
      expect(d2).toEqual({ amount_cents: 630, currency: 'USD' });
    });

    test('receipt and overview: a founder purchase shows up for its buyer, comp credits do not count, a refund is reported', async () => {
      const overview = async () => (await users.out.client.rpc('get_billing_overview').single()).data;
      expect(await overview()).toMatchObject({ founder_pack_purchased: false });
      expect((await users.out.client.rpc('get_my_founder_pack_purchases')).data).toEqual([]);

      // A comp-code credit grant is not a purchase.
      const { data: code } = await adminClient.rpc('admin_create_comp_code', { p_label: 'integration test receipt', p_max_uses: 1, p_grants_credits: 1 });
      const compGroup = await setupGroup(users.out, [], { paywall: 'preview' });
      expect((await users.out.client.rpc('redeem_comp_code', { p_group_id: compGroup.id, p_code: code })).data).toBe('credits_granted');
      expect(await overview()).toMatchObject({ founder_pack_purchased: false });
      expect((await users.out.client.rpc('get_my_founder_pack_purchases')).data).toEqual([]);

      const { founder_pack_credits: pack } = await appConfig();
      const txn = txnId('founder-receipt');
      await processEvent(rcEvent({ app_user_id: users.out.id, product_id: FOUNDER, transaction_id: txn, price_in_purchased_currency: 4.99, currency: 'USD' }));
      const { data: rows, error } = await users.out.client.rpc('get_my_founder_pack_purchases');
      expect(error).toBeNull();
      expect(rows).toHaveLength(1);
      expect(rows![0]).toMatchObject({ credits: pack, amount_cents: 499, currency: 'USD', refunded: false });
      expect(await overview()).toMatchObject({ founder_pack_purchased: true });

      await processEvent(rcEvent({ type: 'CANCELLATION', app_user_id: users.out.id, product_id: FOUNDER, transaction_id: txn }));
      const { data: after } = await users.out.client.rpc('get_my_founder_pack_purchases');
      expect(after![0]).toMatchObject({ refunded: true });
      expect(await overview()).toMatchObject({ founder_pack_purchased: false });

      // The switch and the any-user purchase lookup are service_role only.
      expect((await users.out.client.rpc('admin_enable_paywall')).error).not.toBeNull();
      expect((await users.out.client.rpc('_founder_pack_purchases', { p_user_id: users.a.id })).error).not.toBeNull();
    });

    test("a Play product id with a purchase-option suffix ('founder_pack_999:default') still credits", async () => {
      const txn = txnId('founder-suffix');
      const before = await credits(users.b.id);
      const { founder_pack_credits: pack } = await appConfig();
      expect(await processEvent(rcEvent({ app_user_id: users.b.id, product_id: `${FOUNDER}:default`, transaction_id: txn, price: 4.99, store: 'PLAY_STORE' }))).toBe('applied');
      expect(await credits(users.b.id)).toBe(before + pack);
      // Taken back again so the credit-count assertions in the tests below still hold.
      expect(await processEvent(rcEvent({ type: 'CANCELLATION', app_user_id: users.b.id, product_id: `${FOUNDER}:default`, transaction_id: txn }))).toBe('credits_reversed');
      expect(await credits(users.b.id)).toBe(before);
    });

    test('any member can spend a credit; it unlocks markets and seasons, and cannot be spent twice on one group', async () => {
      const group = await setupGroup(users.owner, [users.a, users.b], { paywall: 'preview' });
      await createMarket(users.a, group.id);
      await createMarket(users.a, group.id);
      const before = await credits(users.a.id);

      const { data, error } = await users.a.client.rpc('redeem_unlock_credit', { p_group_id: group.id });
      expect(error).toBeNull();
      expect(data).toBe('unlocked');
      expect(await credits(users.a.id)).toBe(before - 1);
      expect(await groupRow(group.id)).toMatchObject({ unlock_source: 'credit' });

      const { error: again } = await users.a.client.rpc('redeem_unlock_credit', { p_group_id: group.id });
      expect(again?.message).toMatch(/already unlocked/);
      expect(await credits(users.a.id)).toBe(before - 1);

      expect((await tryCreateMarket(users.owner, group.id)).error).toBeNull();
      expect((await enableSeasons(users.owner, group.id)).error).toBeNull();

      const { data: ev } = await adminClient.from('notification_events').select('actor_id').eq('group_id', group.id).eq('event_type', 'group_unlocked');
      expect(ev).toEqual([{ actor_id: users.a.id }]);
    });

    test('no credits: insufficient, and a non-member gets not_found', async () => {
      const group = await setupGroup(users.owner, [users.b], { paywall: 'preview' });
      expect(await credits(users.b.id)).toBe(0);
      const { error } = await users.b.client.rpc('redeem_unlock_credit', { p_group_id: group.id });
      expect(error?.message).toMatch(/don't have any unlock credits/);
      const { error: outErr } = await users.out.client.rpc('redeem_unlock_credit', { p_group_id: group.id });
      expect(outErr?.message).toMatch(/^not_found:/);
    });

    test('founder refund takes back only unspent credits and flags the rest for review', async () => {
      const txn = txnId('refund-founder');
      const { founder_pack_credits: pack } = await appConfig();
      await processEvent(rcEvent({ app_user_id: users.b.id, product_id: FOUNDER, transaction_id: txn, price: 4.99 }));
      const group = await setupGroup(users.owner, [users.b], { paywall: 'preview' });
      await users.b.client.rpc('redeem_unlock_credit', { p_group_id: group.id });
      expect(await credits(users.b.id)).toBe(pack - 1);

      expect(await processEvent(rcEvent({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', app_user_id: users.b.id, product_id: FOUNDER, transaction_id: txn, price: -4.99 }))).toBe('needs_review');
      expect(await credits(users.b.id)).toBe(0);
      // The group unlocked with the spent credit stays unlocked.
      expect(await groupRow(group.id)).toMatchObject({ unlock_source: 'credit' });
    });
  });

  describe('group unlock purchase', () => {
    test('webhook attributes via subscriber attribute; a second delivery is a no-op', async () => {
      const group = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      const txn = txnId('unlock');
      const event = rcEvent({
        app_user_id: users.a.id,
        product_id: UNLOCK,
        transaction_id: txn,
        subscriber_attributes: { pending_unlock_group_id: { value: group.id, updated_at_ms: Date.now() } },
      });
      expect(await processEvent(event)).toBe('applied');
      expect(await processEvent({ ...event, id: `${event.id}-retry` })).toBe('duplicate');
      expect(await groupRow(group.id)).toMatchObject({ unlock_source: 'purchase' });

      const { data: rows } = await adminClient.from('billing_events').select('amount_cents, environment').eq('provider_event_id', `txn:${txn}`);
      expect(rows).toEqual([{ amount_cents: 199, environment: 'SANDBOX' }]);
    });

    test('an unattributable purchase is logged for review, not dropped', async () => {
      const txn = txnId('noattr');
      expect(await processEvent(rcEvent({ app_user_id: users.a.id, product_id: UNLOCK, transaction_id: txn }))).toBe('unattributed');
      const { data } = await adminClient.from('billing_events').select('needs_review').eq('provider_event_id', `txn:${txn}`).single();
      expect(data!.needs_review).toBe(true);
    });

    test('refund blocks new markets but leaves the running season and existing markets alone', async () => {
      const group = await setupGroup(users.owner, [users.a, users.b], { paywall: 'preview', seasonsEnabled: true, seasonLength: 'manual' });
      const txn = txnId('refund-unlock');
      await processEvent(rcEvent({
        app_user_id: users.a.id,
        product_id: UNLOCK,
        transaction_id: txn,
        subscriber_attributes: { pending_unlock_group_id: { value: group.id } },
      }));
      for (let i = 0; i < 3; i++) await createMarket(users.a, group.id);

      expect(await processEvent(rcEvent({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', app_user_id: users.a.id, product_id: UNLOCK, transaction_id: txn, price: -1.99 }))).toBe('revoked');
      expect(await groupRow(group.id)).toEqual({ unlocked_at: null, unlock_source: null });

      const { error } = await tryCreateMarket(users.owner, group.id);
      expect(error?.message).toMatch(/^payment_required:/);
      const { data: season } = await adminClient.from('seasons').select('status').eq('group_id', group.id).single();
      expect(season!.status).toBe('active');
      const { data: open } = await adminClient.from('markets').select('status').eq('group_id', group.id);
      expect(open!.every((m) => m.status !== 'voided')).toBe(true);
    });
  });

  describe('comp codes', () => {
    test('a code unlocks one group, then is used up; a wrong code is a soft miss', async () => {
      const { data: code, error: codeErr } = await adminClient.rpc('admin_create_comp_code', { p_label: 'integration test' });
      expect(codeErr).toBeNull();
      expect(code).toMatch(/^BARBETS-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);

      const g1 = await setupGroup(users.owner, [users.b], { paywall: 'preview' });
      const g2 = await setupGroup(users.owner, [users.b], { paywall: 'preview' });

      const { data: miss, error: missErr } = await users.b.client.rpc('redeem_comp_code', { p_group_id: g1.id, p_code: 'BARBETS-NOPE-NOPE' });
      expect(missErr).toBeNull();
      expect(miss).toBe('invalid_code');

      const { data, error } = await users.b.client.rpc('redeem_comp_code', { p_group_id: g1.id, p_code: String(code).toLowerCase() });
      expect(error).toBeNull();
      expect(data).toBe('unlocked');
      expect(await groupRow(g1.id)).toMatchObject({ unlock_source: 'comp' });

      const { error: used } = await users.b.client.rpc('redeem_comp_code', { p_group_id: g2.id, p_code: code });
      expect(used?.message).toMatch(/already been used/);

      await adminClient.from('comp_codes').delete().eq('code', code);
    });

    test('a credit code adds credits to the redeemer, once per user', async () => {
      const { data: code } = await adminClient.rpc('admin_create_comp_code', { p_label: 'integration test credits', p_max_uses: 5, p_grants_credits: 3 });
      const group = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      const before = await credits(users.a.id);
      const { data } = await users.a.client.rpc('redeem_comp_code', { p_group_id: group.id, p_code: code });
      expect(data).toBe('credits_granted');
      expect(await credits(users.a.id)).toBe(before + 3);
      const { error } = await users.a.client.rpc('redeem_comp_code', { p_group_id: group.id, p_code: code });
      expect(error?.message).toMatch(/already used this code/);
      await adminClient.from('comp_codes').delete().eq('code', code);
    });

    test('admin and internal functions are not callable by a signed-in user', async () => {
      for (const [fn, args] of [
        ['admin_comp_group', { p_group_id: '00000000-0000-0000-0000-000000000000' }],
        ['admin_create_comp_code', { p_label: 'x' }],
        ['process_revenuecat_event', { p_event: {} }],
        ['_apply_group_unlock', { p_group_id: '00000000-0000-0000-0000-000000000000', p_source: 'comp', p_user_id: null, p_event_id: 'x' }],
      ] as const) {
        const { error } = await users.a.client.rpc(fn, args);
        expect(error, fn).not.toBeNull();
      }
    });
  });

  describe('sweeps and deletion', () => {
    test('a paid group skips the 90-day inactivity sweep; an unpaid one does not', async () => {
      const paid = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      const free = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      await adminClient.rpc('admin_comp_group', { p_group_id: paid.id, p_note: 'sweep test' });
      await backdate('groups', 'id', paid.id, 'created_at', 100 * 24);
      await backdate('groups', 'id', free.id, 'created_at', 100 * 24);

      await adminClient.rpc('expire_stale');
      const { data } = await adminClient.from('groups').select('id, deletion_scheduled_at').in('id', [paid.id, free.id]);
      const byId = Object.fromEntries(data!.map((g) => [g.id, g.deletion_scheduled_at]));
      expect(byId[paid.id]).toBeNull();
      expect(byId[free.id]).not.toBeNull();
    });

    test('delete_group still works with billing rows, which survive with group_id nulled', async () => {
      const group = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      const txn = txnId('delete');
      await processEvent(rcEvent({
        app_user_id: users.a.id,
        product_id: UNLOCK,
        transaction_id: txn,
        subscriber_attributes: { pending_unlock_group_id: { value: group.id } },
      }));
      const { error } = await users.owner.client.rpc('delete_group', { p_group_id: group.id });
      expect(error).toBeNull();
      const { data } = await adminClient.from('billing_events').select('group_id, user_id').eq('provider_event_id', `txn:${txn}`).single();
      expect(data).toEqual({ group_id: null, user_id: users.a.id });
    });
  });

  describe('admin console billing tools (20261202100000)', () => {
    // Never calls set_paywall_enforced as an admin: that is the global switch (see the file header).
    beforeAll(async () => {
      await adminClient.from('app_admins').insert({ user_id: users.b.id });
    });
    afterAll(async () => {
      await adminClient.from('app_admins').delete().eq('user_id', users.b.id);
    });

    test('a non-admin is refused by every one of them, the switch included', async () => {
      const c = users.a.client;
      expect((await c.rpc('get_paywall_admin_state')).error?.message).toMatch(/^forbidden:/);
      expect((await c.rpc('set_paywall_enforced', { p_enforced: true })).error?.message).toMatch(/^forbidden:/);
      expect((await c.rpc('set_paywall_enforced', { p_enforced: false })).error?.message).toMatch(/^forbidden:/);
      expect((await c.rpc('create_group_comp_code', { p_label: 'nope' })).error?.message).toMatch(/^forbidden:/);
      expect((await c.rpc('list_comp_codes')).error?.message).toMatch(/^forbidden:/);
      expect((await c.rpc('_set_paywall_enforced', { p_enforced: true })).error).not.toBeNull();
    });

    test('state reports the switch and group counts', async () => {
      const { data, error } = await users.b.client.rpc('get_paywall_admin_state').single();
      expect(error).toBeNull();
      expect(data).toMatchObject({ free_market_limit: expect.any(Number), private_groups: expect.any(Number), locked_groups: expect.any(Number) });
      expect(typeof (data as { paywall_enforced: boolean }).paywall_enforced).toBe('boolean');
    });

    test('an admin makes a group code that unlocks a group, and sees it in the list with its use', async () => {
      const { data: code, error } = await users.b.client.rpc('create_group_comp_code', { p_label: 'integration test admin console', p_max_uses: 2 });
      expect(error).toBeNull();
      expect(code).toMatch(/^BARBETS-/);

      const group = await setupGroup(users.owner, [users.a], { paywall: 'preview' });
      expect((await users.a.client.rpc('redeem_comp_code', { p_group_id: group.id, p_code: code })).data).toBe('unlocked');
      expect(await groupRow(group.id)).toMatchObject({ unlock_source: 'comp' });

      const { data: list } = await users.b.client.rpc('list_comp_codes');
      expect((list as { code: string }[]).find((r) => r.code === code)).toMatchObject({ label: 'integration test admin console', max_uses: 2, uses: 1, grants_credits: null });
    });

    test('bad input is a friendly invalid_operation', async () => {
      const c = users.b.client;
      expect((await c.rpc('create_group_comp_code', { p_label: '  ' })).error?.message).toMatch(/^invalid_operation:/);
      expect((await c.rpc('create_group_comp_code', { p_label: 'x', p_max_uses: 0 })).error?.message).toMatch(/^invalid_operation:/);
      expect((await c.rpc('create_group_comp_code', { p_label: 'x', p_expires_at: new Date(Date.now() - 1000).toISOString() })).error?.message).toMatch(/^invalid_operation:/);
    });
  });
});
