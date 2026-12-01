import 'server-only';
import { isBillingProductId, type BillingProductId } from '@/lib/billing';

/**
 * Server-side check of a store purchase against RevenueCat's REST API v2,
 * used by claimStorePurchase() so the app's own "I just bought this" call can
 * be trusted without waiting for the webhook.
 *
 * Fails closed: any unexpected response shape returns null and the caller
 * simply waits for the webhook, which is the source of truth. That is
 * deliberate, since parts of the v2 response shape were not confirmable from
 * RevenueCat's docs when this was written (see ARCHITECTURE.md "Paywall &
 * billing"); a wrong guess here costs latency, never money or a wrong unlock.
 *
 * Env: REVENUECAT_PROJECT_ID, REVENUECAT_V2_SECRET_KEY (a v2 secret key with
 * customer_information:purchases:read and project_configuration:products:read).
 */

const API = 'https://api.revenuecat.com/v2';

export interface VerifiedPurchase {
  productId: BillingProductId;
  storeTransactionId: string;
  purchasedAt: string | null;
  environment: string | null;
  raw: unknown;
}

async function rcGet(path: string): Promise<unknown | null> {
  const key = process.env.REVENUECAT_V2_SECRET_KEY;
  if (!key) return null;
  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  return res.json();
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** Returns the purchase only if it exists, belongs to `userId`, is still owned, and is one of our products. */
export async function verifyStorePurchase(userId: string, storeTransactionId: string): Promise<VerifiedPurchase | null> {
  const projectId = process.env.REVENUECAT_PROJECT_ID;
  if (!projectId) return null;
  const p = encodeURIComponent(projectId);

  const list = await rcGet(`/projects/${p}/purchases?store_purchase_identifier=${encodeURIComponent(storeTransactionId)}`);
  const items = isRec(list) && Array.isArray(list.items) ? list.items : [];
  const purchase = items.find(
    (it): it is Rec => isRec(it) && str(it.store_purchase_identifier) === storeTransactionId && str(it.customer_id) === userId,
  );
  if (!purchase || str(purchase.status) !== 'owned') return null;

  // v2's purchase.product_id is RevenueCat's own product id, not the store
  // identifier, so look the product up to compare against ours.
  const rcProductId = str(purchase.product_id);
  if (!rcProductId) return null;
  const product = await rcGet(`/projects/${p}/products/${encodeURIComponent(rcProductId)}`);
  // A Play one-time product can carry its purchase option ('founder_pack_999:default'); the part
  // before the colon is the product. Mirrors process_revenuecat_event (20261201120000).
  const storeIdentifier = isRec(product) ? (str(product.store_identifier)?.split(':')[0] ?? null) : null;
  if (!isBillingProductId(storeIdentifier)) return null;

  const purchasedAtRaw = purchase.purchased_at;
  return {
    productId: storeIdentifier,
    storeTransactionId,
    purchasedAt: typeof purchasedAtRaw === 'number' ? new Date(purchasedAtRaw).toISOString() : str(purchasedAtRaw),
    environment: str(purchase.environment),
    raw: { purchase, product },
  };
}
