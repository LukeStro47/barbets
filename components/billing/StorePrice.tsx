'use client';

import { useEffect, useState } from 'react';
import { getProductPrice } from '@/lib/purchases';
import type { BillingProductId } from '@/lib/billing';

/**
 * The store's localized price for a product, for a receipt whose server record has no amount yet
 * (the app's own claim records no price; RevenueCat's webhook fills it in seconds later). Outside
 * the app, or before the store answers, says "Processing" instead of guessing a currency.
 */
export function StorePrice({ userId, productId }: { userId: string; productId: BillingProductId }) {
  const [price, setPrice] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getProductPrice(userId, productId).then((p) => !cancelled && setPrice(p));
    return () => {
      cancelled = true;
    };
  }, [userId, productId]);
  return <>{price ?? 'Processing'}</>;
}
