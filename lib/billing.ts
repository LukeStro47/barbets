/**
 * Shared billing constants. Product ids must match App Store Connect, the Play
 * Console, RevenueCat, and the hard-coded ids in _record_store_purchase()
 * (20261130110000_paywall_group_unlock.sql). Client-safe: no secrets here.
 */
export const FOUNDER_PACK_PRODUCT_ID = 'founder_pack_999';
export const GROUP_UNLOCK_PRODUCT_ID = 'group_unlock_199';
export type BillingProductId = typeof FOUNDER_PACK_PRODUCT_ID | typeof GROUP_UNLOCK_PRODUCT_ID;

/** The founder pack receipt: where a purchase lands, and where You's "Group unlocks" row links. */
export const FOUNDER_RECEIPT_HREF = '/profile/purchases';

export function isBillingProductId(value: unknown): value is BillingProductId {
  return value === FOUNDER_PACK_PRODUCT_ID || value === GROUP_UNLOCK_PRODUCT_ID;
}

/**
 * RevenueCat subscriber attribute the app sets to the target group id right
 * before buying `group_unlock_199`, so the webhook can attribute the purchase
 * even if the app never gets to make its own claim call. Read by
 * process_revenuecat_event() as subscriber_attributes.pending_unlock_group_id.value.
 */
export const PENDING_UNLOCK_GROUP_ATTRIBUTE = 'pending_unlock_group_id';

export interface GroupUnlockStatus {
  unlocked: boolean;
  /** 'purchase' | 'credit' | 'comp' | 'grandfathered' | 'public', or null while still on the free tier. */
  unlock_source: string | null;
  free_used: number;
  free_limit: number;
  can_create_market: boolean;
  /** The signed-in user's own unspent credits. */
  credits: number;
  founder_pack_on_sale: boolean;
}

export interface BillingOverview {
  credits: number;
  founder_pack_on_sale: boolean;
  founder_pack_closes_at: string;
  founder_pack_credits: number;
  paywall_enforced: boolean;
  /** Whether a group created right now could start with seasons on. */
  new_group_unlocked: boolean;
  /** The caller has bought (and not been refunded) a founder pack. Hides the offer. */
  founder_pack_purchased: boolean;
  /** Groups created before this are free for good once the paywall is enforced. */
  grandfather_cutoff: string;
}

/** One row of get_my_founder_pack_purchases(), newest first. */
export interface FounderPackPurchase {
  purchased_at: string;
  credits: number;
  /** Null until RevenueCat's webhook fills it in (the app's own claim records no price). */
  amount_cents: number | null;
  currency: string | null;
  refunded: boolean;
}

/** "$4.99", "£4.99", "4,99 €": an amount in the buyer's own currency, in their locale. */
export function formatMoney(amountCents: number, currency: string, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toFixed(2)} ${currency}`;
  }
}
