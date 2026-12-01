'use client';

import { useEffect } from 'react';
import { ensurePurchasesUser } from '@/lib/purchases';

/**
 * Ties RevenueCat's app user id to the signed-in Supabase user on every app load, so a purchase's
 * webhook arrives with app_user_id = our user id. Mounted in app/(app)/layout.tsx. A no-op in a
 * browser or on a binary without the plugin. There is deliberately no logOut on sign-out: the
 * next sign-in calls logIn with the new id, which switches the RevenueCat user, and logOut on a
 * configured-with-id user only creates an anonymous id nothing would ever buy with.
 */
export function PurchasesBootstrap({ userId }: { userId: string }) {
  useEffect(() => {
    void ensurePurchasesUser(userId);
  }, [userId]);
  return null;
}
