'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/cn';
import { getBillingOverview, claimStorePurchase } from '@/lib/actions/billing';
import { buyProduct, getProductPrice, platformState } from '@/lib/purchases';
import { FOUNDER_PACK_PRODUCT_ID, FOUNDER_RECEIPT_HREF, GROUP_UNLOCK_PRODUCT_ID, type BillingOverview } from '@/lib/billing';

/**
 * The founder pack offer on the groups hub (app_config.founder_pack_credits unlocks, sold until
 * founder_pack_closes_at). Shown only inside an app binary that has the purchases plugin, only
 * while the offer is on sale, and only to someone who hasn't bought one yet: there is no web
 * purchase path, and an old binary can't buy it. A successful purchase goes to the receipt.
 *
 * Both prices are the store's localized strings (the buyer's currency), with US prices only as
 * the fallback while they load.
 *
 * Fetches its own state so it can be dropped onto a Server Component page without threading
 * billing data through it.
 */
export function FounderPackCard({ userId, className }: { userId: string; className?: string }) {
  const router = useRouter();
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [canBuy, setCanBuy] = useState(false);
  const [price, setPrice] = useState<string | null>(null);
  const [unlockPrice, setUnlockPrice] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'working' | 'waiting'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const ready = platformState() === 'ready';
    setCanBuy(ready);
    void getBillingOverview().then((res) => {
      if (!cancelled && res.data) setOverview(res.data);
    });
    if (ready) {
      void getProductPrice(userId, FOUNDER_PACK_PRODUCT_ID).then((p) => !cancelled && setPrice(p));
      void getProductPrice(userId, GROUP_UNLOCK_PRODUCT_ID).then((p) => !cancelled && setUnlockPrice(p));
    }
    return () => {
      cancelled = true;
    };
  }, [userId]);

  async function waitUntilCredited(before: number) {
    setPhase('waiting');
    for (let i = 0; i < 15; i++) {
      const res = await getBillingOverview();
      if (res.data && (res.data.credits > before || res.data.founder_pack_purchased)) {
        router.push(`${FOUNDER_RECEIPT_HREF}?new=1`);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    setPhase('idle');
    setMessage('Your purchase went through and is still processing. Your unlocks will show up on the You tab within a few minutes, no need to buy again.');
  }

  async function buy() {
    if (!overview) return;
    const before = overview.credits;
    setPhase('working');
    setMessage(null);
    const outcome = await buyProduct(userId, FOUNDER_PACK_PRODUCT_ID);
    if (outcome.status === 'cancelled') return setPhase('idle');
    if (outcome.status === 'error') {
      setPhase('idle');
      setMessage(outcome.message);
      return;
    }
    await claimStorePurchase({ storeTransactionId: outcome.storeTransactionId });
    await waitUntilCredited(before);
  }

  if (!overview || !overview.founder_pack_on_sale || !canBuy || overview.founder_pack_purchased) return null;

  const closes = new Date(overview.founder_pack_closes_at);
  // The close instant is midnight Eastern, so the last day to buy is the day before, there.
  const lastMoment = new Date(closes.getTime() - 1);
  const lastDay = lastMoment.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
  const lastYear = lastMoment.toLocaleDateString('en-US', { year: 'numeric', timeZone: 'America/New_York' });
  const n = overview.founder_pack_credits;
  const unlock = unlockPrice ?? '$1.99';

  return (
    <div className={cn('rounded-[24px] bg-ink px-5 py-5 text-surface', className)}>
      <p className="text-[10.5px] font-bold tracking-[0.1em] text-on-ink uppercase">Founder pack · ends {lastDay}</p>
      <p className="mt-2 text-[19px] font-extrabold tracking-[-0.02em]">
        <span className="font-mono tabular-nums">{n}</span> group unlocks for <span className="font-mono tabular-nums">{price ?? '$4.99'}</span>
      </p>
      <p className="mt-1.5 text-[13px] leading-relaxed text-surface/70">
        {overview.paywall_enforced ? 'New groups cost ' : 'Soon, new groups will cost '}
        <span className="font-mono tabular-nums">{unlock}</span> to unlock more than 2 markets. Founder pricing ends with {lastYear}, so grab
        your <span className="font-mono tabular-nums">{n}</span> before the new year.
      </p>
      <Button variant="accent" size="lg" className="mt-4 w-full" disabled={phase !== 'idle'} onClick={buy}>
        {phase === 'waiting' ? 'Confirming your purchase…' : 'Get the founder pack'}
      </Button>
      {message && <p className="mt-3 text-[12.5px] text-surface/80">{message}</p>}
      <p className="mt-3 text-[11px] leading-relaxed text-surface/50">Unlocks features only, tokens can&apos;t be bought.</p>
    </div>
  );
}
