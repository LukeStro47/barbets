'use client';

import { Capacitor } from '@capacitor/core';
import { Purchases, PRODUCT_CATEGORY, PURCHASES_ERROR_CODE } from '@revenuecat/purchases-capacitor';
import { PENDING_UNLOCK_GROUP_ATTRIBUTE, type BillingProductId } from '@/lib/billing';

/**
 * The client half of in-app purchases (see ARCHITECTURE.md "Paywall & billing").
 *
 * The WebView loads app.mybarbets.com, so this code ships with a Vercel deploy, but the native
 * RevenueCat plugin only exists in a binary built after it was added. Everything here checks
 * `purchasesAvailable()` first, so an old binary, or a browser, never reaches the plugin:
 * - browser: `platformState()` is 'web', and the UI says "Get the app to unlock";
 * - old binary (native, no plugin): 'update_required', and the UI says "Update the app";
 * - new binary: 'ready'.
 *
 * The SDK keys are public by design (they ship inside every app), so they live here rather than
 * in env. They only identify the RevenueCat project and platform.
 */
const SDK_KEYS = {
  ios: 'appl_VkhrUGQVirHltRUdDcanbMmMLAy',
  android: 'goog_FuunZGstyMcMSmCaBlfWTPskQDK',
} as const;

export type PurchasePlatformState = 'web' | 'update_required' | 'ready';

export function platformState(): PurchasePlatformState {
  if (!Capacitor.isNativePlatform()) return 'web';
  return Capacitor.isPluginAvailable('Purchases') ? 'ready' : 'update_required';
}

export function purchasesAvailable(): boolean {
  return platformState() === 'ready';
}

let configuredFor: string | null = null;

/**
 * Configures RevenueCat with the Supabase user id as its app user id (so the webhook's
 * app_user_id is our user id), or switches user if a different account signed in since.
 * Safe to call on every app load. Never throws: a failure here only means purchases won't work
 * this session, which the purchase call itself reports.
 */
export async function ensurePurchasesUser(userId: string): Promise<void> {
  if (!purchasesAvailable() || configuredFor === userId) return;
  try {
    const { isConfigured } = await Purchases.isConfigured();
    if (!isConfigured) {
      const apiKey = Capacitor.getPlatform() === 'ios' ? SDK_KEYS.ios : SDK_KEYS.android;
      await Purchases.configure({ apiKey, appUserID: userId });
    } else {
      await Purchases.logIn({ appUserID: userId });
    }
    configuredFor = userId;
  } catch {
    configuredFor = null;
  }
}

/** The store's localized price string ("$1.99", "1,99 €"), or null if it can't be fetched. */
export async function getProductPrice(userId: string, productId: BillingProductId): Promise<string | null> {
  if (!purchasesAvailable()) return null;
  try {
    await ensurePurchasesUser(userId);
    const { products } = await Purchases.getProducts({ productIdentifiers: [productId], type: PRODUCT_CATEGORY.NON_SUBSCRIPTION });
    return products.find((p) => p.identifier === productId)?.priceString ?? null;
  } catch {
    return null;
  }
}

export type PurchaseOutcome =
  | { status: 'purchased'; storeTransactionId: string }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/**
 * Buys one of our consumables. For a group unlock, `groupId` is written to the
 * pending_unlock_group_id subscriber attribute first so the webhook can attribute the purchase
 * even if the app is killed before claimStorePurchase() runs.
 */
export async function buyProduct(userId: string, productId: BillingProductId, groupId?: string): Promise<PurchaseOutcome> {
  if (!purchasesAvailable()) return { status: 'error', message: 'Purchases need the latest version of the app.' };
  try {
    await ensurePurchasesUser(userId);
    if (groupId) await Purchases.setAttributes({ [PENDING_UNLOCK_GROUP_ATTRIBUTE]: groupId });

    const { products } = await Purchases.getProducts({ productIdentifiers: [productId], type: PRODUCT_CATEGORY.NON_SUBSCRIPTION });
    const product = products.find((p) => p.identifier === productId) ?? products[0];
    if (!product) return { status: 'error', message: "The store isn't offering this right now. Try again in a bit." };

    const result = await Purchases.purchaseStoreProduct({ product });
    const storeTransactionId = result.transaction?.transactionIdentifier;
    if (!storeTransactionId) return { status: 'error', message: 'The store finished without a receipt. If you were charged, it will show up shortly.' };
    return { status: 'purchased', storeTransactionId };
  } catch (e) {
    const err = e as { code?: string; userCancelled?: boolean | null; message?: string };
    if (err?.userCancelled || err?.code === PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR) return { status: 'cancelled' };
    return { status: 'error', message: err?.message || 'The purchase didn\'t go through. You weren\'t charged.' };
  }
}

/**
 * Apple requires a visible "Restore purchases" control. Our products are consumables whose effect
 * lives on our server (a group's unlock, a credit balance), so there is nothing to restore on the
 * device; this re-syncs RevenueCat so any purchase the store knows about but our server missed is
 * re-sent, then the caller refreshes status from the server.
 */
export async function restorePurchases(userId: string): Promise<{ ok: boolean; message?: string }> {
  if (!purchasesAvailable()) return { ok: false, message: 'Restoring purchases needs the latest version of the app.' };
  try {
    await ensurePurchasesUser(userId);
    await Purchases.restorePurchases();
    return { ok: true };
  } catch (e) {
    return { ok: false, message: (e as { message?: string })?.message || "Couldn't reach the store. Try again in a bit." };
  }
}
