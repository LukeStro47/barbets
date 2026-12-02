'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { runRpc, type ActionResult } from '@/lib/errors';
import { verifyStorePurchase } from '@/lib/revenuecat';
import type { BillingOverview, FounderPackPurchase, GroupUnlockStatus } from '@/lib/billing';

/** Paywall state for one group, from the caller's point of view (their own credits included). */
export async function getUnlockStatus(groupId: string): Promise<ActionResult<GroupUnlockStatus>> {
  const supabase = await createClient();
  return runRpc<GroupUnlockStatus>(await supabase.rpc('get_group_unlock_status', { p_group_id: groupId }));
}

export async function getBillingOverview(): Promise<ActionResult<BillingOverview>> {
  const supabase = await createClient();
  return runRpc<BillingOverview>(await supabase.rpc('get_billing_overview'));
}

/** The caller's founder pack purchases, newest first (the receipt page). */
export async function getMyFounderPackPurchases(): Promise<ActionResult<FounderPackPurchase[]>> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc('get_my_founder_pack_purchases');
  if (error) return runRpc<FounderPackPurchase[]>({ data: null, error });
  return { data: (data ?? []) as FounderPackPurchase[] };
}

function revalidateGroup(groupId: string) {
  revalidatePath(`/groups/${groupId}`, 'layout');
}

/** Spends one of the caller's founder-pack credits to unlock `groupId`. Any member may do this. */
export async function redeemUnlockCredit(groupId: string): Promise<ActionResult<'unlocked'>> {
  const supabase = await createClient();
  const result = await runRpc<'unlocked'>(await supabase.rpc('redeem_unlock_credit', { p_group_id: groupId }));
  if (!result.error) revalidateGroup(groupId);
  return result;
}

/** Redeems a free comp code. A wrong code comes back as a normal error, not a throw. */
export async function redeemCompCode(groupId: string, code: string): Promise<ActionResult<'unlocked' | 'credits_granted'>> {
  const supabase = await createClient();
  const result = await runRpc<'unlocked' | 'credits_granted' | 'invalid_code'>(
    await supabase.rpc('redeem_comp_code', { p_group_id: groupId, p_code: code }),
  );
  if (result.error) return result;
  if (result.data === 'invalid_code') return { error: "That code isn't valid. Check it and try again.", code: 'invalid_operation' };
  revalidateGroup(groupId);
  return { data: result.data as 'unlocked' | 'credits_granted' };
}

export type ClaimOutcome = 'applied' | 'duplicate' | 'already_unlocked' | 'pending';

/**
 * Called by the app right after a successful in-app purchase. Verifies the
 * transaction with RevenueCat (so a client can't claim a purchase it didn't
 * make, or claim a $1.99 unlock as a founder pack) and applies it. The webhook
 * applies the same purchase under the same key, so whichever lands second is a
 * no-op. 'pending' means it couldn't be verified yet: the UI should keep
 * polling getUnlockStatus, since the webhook will still deliver it.
 */
export async function claimStorePurchase(input: { storeTransactionId: string; groupId?: string | null }): Promise<ActionResult<ClaimOutcome>> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: 'Not signed in.' };

  const txn = input.storeTransactionId?.trim();
  if (!txn) return { error: 'Missing purchase details.' };

  const verified = await verifyStorePurchase(user.id, txn).catch(() => null);
  if (!verified) return { data: 'pending' };

  if (verified.productId === 'group_unlock_199') {
    if (!input.groupId) return { data: 'pending' };
    // Membership check under the caller's own authority: not_found if they
    // aren't in this group, same as every other group read.
    const status = await runRpc(await supabase.rpc('get_group_unlock_status', { p_group_id: input.groupId }));
    if (status.error) return status;
  }

  const admin = createAdminClient();
  const result = await runRpc<string>(
    await admin.rpc('_record_store_purchase', {
      p_user_id: user.id,
      p_product: verified.productId,
      p_transaction_id: verified.storeTransactionId,
      p_group_id: verified.productId === 'group_unlock_199' ? input.groupId : null,
      p_purchased_at: verified.purchasedAt,
      p_environment: verified.environment,
      p_amount_cents: null,
      p_currency: null,
      p_raw: { source: 'client_claim', revenuecat: verified.raw },
    }),
  );
  if (result.error) return result;
  if (input.groupId) revalidateGroup(input.groupId);
  const outcome = result.data;
  return { data: outcome === 'applied' || outcome === 'duplicate' || outcome === 'already_unlocked' ? outcome : 'pending' };
}
