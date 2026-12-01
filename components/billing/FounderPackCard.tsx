'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { cn } from '@/lib/cn';
import { getBillingOverview, claimStorePurchase } from '@/lib/actions/billing';
import { buyProduct, getProductPrice, platformState } from '@/lib/purchases';
import { FOUNDER_PACK_PRODUCT_ID, type BillingOverview } from '@/lib/billing';

/**
 * The founder pack offer (10 group unlocks, sold until app_config.founder_pack_closes_at). Shown
 * on the groups hub and on You, only inside an app binary that has the purchases plugin and only
 * while the offer is on sale: there is no web purchase path, and an old binary can't buy it.
 * With `showBalance`, also shows the user's unspent credits after the window closes (on You).
 *
 * Fetches its own state so it can be dropped onto a Server Component page without threading
 * billing data through it.
 */
export function FounderPackCard({ userId, showBalance = false, className }: { userId: string; showBalance?: boolean; className?: string }) {
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [canBuy, setCanBuy] = useState(false);
  const [price, setPrice] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'working' | 'waiting' | 'done'>('idle');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const ready = platformState() === 'ready';
    setCanBuy(ready);
    void getBillingOverview().then((res) => {
      if (!cancelled && res.data) setOverview(res.data);
    });
    if (ready) void getProductPrice(userId, FOUNDER_PACK_PRODUCT_ID).then((p) => !cancelled && setPrice(p));
    return () => {
      cancelled = true;
    };
  }, [userId]);

  async function refreshUntilCredited(before: number) {
    setPhase('waiting');
    for (let i = 0; i < 15; i++) {
      const res = await getBillingOverview();
      if (res.data) {
        setOverview(res.data);
        if (res.data.credits > before) {
          setPhase('done');
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    setPhase('idle');
    setMessage('Your purchase went through and is still processing. Your credits will show up within a few minutes, no need to buy again.');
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
    await refreshUntilCredited(before);
  }

  if (!overview) return null;

  const onSale = overview.founder_pack_on_sale && canBuy;
  if (!onSale) {
    if (!showBalance || overview.credits < 1) return null;
    return (
      <div className={cn('flex items-center justify-between rounded-[20px] border border-hairline bg-surface px-[18px] py-4', className)}>
        <span>
          <span className="block text-[14px] font-bold text-ink">Group unlocks</span>
          <span className="mt-0.5 block text-[12px] text-faint">Use one from any group&apos;s unlock screen</span>
        </span>
        <span className="font-mono text-[18px] font-semibold text-ink tabular-nums">{overview.credits}</span>
      </div>
    );
  }

  const closes = new Date(overview.founder_pack_closes_at);
  // The close instant is midnight Eastern, so the last day to buy is the day before, there.
  const lastDay = new Date(closes.getTime() - 1).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });

  return (
    <div className={cn('rounded-[24px] bg-ink px-5 py-5 text-surface', className)}>
      <p className="text-[10.5px] font-bold tracking-[0.1em] text-on-ink uppercase">Founder pack</p>
      <p className="mt-2 text-[19px] font-extrabold tracking-[-0.02em]">
        <span className="font-mono tabular-nums">{overview.founder_pack_credits}</span> group unlocks for{' '}
        <span className="font-mono tabular-nums">{price ?? '$9.99'}</span>
      </p>
      <p className="mt-1.5 text-[13px] leading-relaxed text-surface/70">
        Each one unlocks a group for good: unlimited markets and seasons. They never expire. On sale until {lastDay} only.
      </p>
      {overview.credits > 0 && (
        <p className="mt-3 text-[12.5px] text-surface/70">
          You have <span className="font-mono font-semibold text-surface tabular-nums">{overview.credits}</span> {overview.credits === 1 ? 'unlock' : 'unlocks'} ready to use.
        </p>
      )}
      {phase === 'done' ? (
        <p className="mt-4 text-[14px] font-bold text-on-ink">Added to your account. Thanks for backing Barbets early.</p>
      ) : (
        <Button variant="accent" size="lg" className="mt-4 w-full" disabled={phase !== 'idle'} onClick={buy}>
          {phase === 'waiting' ? 'Confirming your purchase…' : 'Get the founder pack'}
        </Button>
      )}
      {message && <p className="mt-3 text-[12.5px] text-surface/80">{message}</p>}
      <p className="mt-3 text-[11px] leading-relaxed text-surface/50">
        One-time purchase through the App Store or Google Play. Unlocks features only, tokens can&apos;t be bought.
      </p>
    </div>
  );
}
