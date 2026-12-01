'use client';

import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { getUnlockStatus, redeemUnlockCredit, redeemCompCode, claimStorePurchase } from '@/lib/actions/billing';
import { buyProduct, getProductPrice, platformState, restorePurchases, type PurchasePlatformState } from '@/lib/purchases';
import { GROUP_UNLOCK_PRODUCT_ID, type GroupUnlockStatus } from '@/lib/billing';

/**
 * The one unlock sheet, mounted once in app/(app)/layout.tsx and opened from anywhere with
 * openUnlockSheet(): BottomNav's "+" once the free markets are used, the create-market form on a
 * payment_required error, and every seasons toggle. Owns the whole flow (credit, comp code,
 * in-app purchase, the wait for the webhook) so no call site re-implements any of it.
 */
export const OPEN_UNLOCK_SHEET_EVENT = 'barbets:open-unlock-sheet';

export type UnlockReason = 'markets' | 'seasons' | 'manage';

export function openUnlockSheet(detail: { groupId: string; groupName?: string; reason?: UnlockReason }) {
  window.dispatchEvent(new CustomEvent(OPEN_UNLOCK_SHEET_EVENT, { detail }));
}

type Phase = 'idle' | 'working' | 'waiting' | 'done';

const POLL_MS = 2000;
const POLL_LIMIT = 15;

export function UnlockSheet({ userId }: { userId: string }) {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  const [target, setTarget] = useState<{ groupId: string; groupName?: string; reason: UnlockReason } | null>(null);
  const [status, setStatus] = useState<GroupUnlockStatus | null>(null);
  const [platform, setPlatform] = useState<PurchasePlatformState>('web');
  const [price, setPrice] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [codeOpen, setCodeOpen] = useState(false);
  const [code, setCode] = useState('');

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ groupId: string; groupName?: string; reason?: UnlockReason }>).detail;
      if (!d?.groupId) return;
      setTarget({ groupId: d.groupId, groupName: d.groupName, reason: d.reason ?? 'markets' });
      setStatus(null);
      setPhase('idle');
      setError(null);
      setNotice(null);
      setCodeOpen(false);
      setCode('');
    };
    window.addEventListener(OPEN_UNLOCK_SHEET_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_UNLOCK_SHEET_EVENT, onOpen);
  }, []);

  const refresh = useCallback(async (groupId: string) => {
    const res = await getUnlockStatus(groupId);
    if (res.error) {
      setError(res.error);
      return null;
    }
    setStatus(res.data ?? null);
    return res.data ?? null;
  }, []);

  useEffect(() => {
    if (!target) return;
    const p = platformState();
    setPlatform(p);
    void refresh(target.groupId);
    if (p === 'ready') void getProductPrice(userId, GROUP_UNLOCK_PRODUCT_ID).then(setPrice);
  }, [target, refresh, userId]);

  useEffect(() => {
    if (!target) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [target]);

  const close = () => {
    if (phase === 'working') return;
    if (phase === 'done') router.refresh();
    setTarget(null);
  };

  async function finishWhenUnlocked(groupId: string) {
    setPhase('waiting');
    for (let i = 0; i < POLL_LIMIT; i++) {
      const s = await refresh(groupId);
      if (s?.unlocked) {
        setPhase('done');
        return;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    setPhase('idle');
    setNotice("Your purchase went through and is still processing. The group will unlock within a few minutes, no need to buy again.");
  }

  async function spendCredit() {
    if (!target) return;
    setPhase('working');
    setError(null);
    const res = await redeemUnlockCredit(target.groupId);
    if (res.error) {
      setPhase('idle');
      setError(res.error);
      return;
    }
    await refresh(target.groupId);
    setPhase('done');
  }

  async function buy() {
    if (!target) return;
    setPhase('working');
    setError(null);
    setNotice(null);
    const outcome = await buyProduct(userId, GROUP_UNLOCK_PRODUCT_ID, target.groupId);
    if (outcome.status === 'cancelled') {
      setPhase('idle');
      return;
    }
    if (outcome.status === 'error') {
      setPhase('idle');
      setError(outcome.message);
      return;
    }
    const claim = await claimStorePurchase({ storeTransactionId: outcome.storeTransactionId, groupId: target.groupId });
    if (!claim.error && (claim.data === 'applied' || claim.data === 'duplicate')) {
      await refresh(target.groupId);
      setPhase('done');
      return;
    }
    await finishWhenUnlocked(target.groupId);
  }

  async function redeem() {
    if (!target || !code.trim()) return;
    setPhase('working');
    setError(null);
    const res = await redeemCompCode(target.groupId, code);
    setPhase('idle');
    if (res.error) {
      setError(res.error);
      return;
    }
    if (res.data === 'credits_granted') {
      setCodeOpen(false);
      setCode('');
      await refresh(target.groupId);
      setNotice('Credits added to your account. Use one below to unlock this group.');
      return;
    }
    await refresh(target.groupId);
    setPhase('done');
  }

  async function restore() {
    if (!target) return;
    setPhase('working');
    setError(null);
    const res = await restorePurchases(userId);
    if (!res.ok) {
      setPhase('idle');
      setError(res.message ?? null);
      return;
    }
    const s = await refresh(target.groupId);
    setPhase(s?.unlocked ? 'done' : 'idle');
    if (!s?.unlocked) setNotice('Nothing to restore for this group. If you bought an unlock in the last few minutes, it will show up shortly.');
  }

  if (!mounted || !target) return null;

  const name = target.groupName ?? 'this group';
  const busy = phase === 'working' || phase === 'waiting';
  const credits = status?.credits ?? 0;

  const heading =
    phase === 'done'
      ? 'Unlocked for good'
      : target.reason === 'seasons'
        ? 'Seasons need an unlocked group'
        : target.reason === 'manage'
          ? `Unlock ${name}`
          : status && !status.can_create_market
            ? `You've used your ${status.free_limit} free markets`
            : `Unlock ${name}`;

  return createPortal(
    <>
      <div onClick={close} className="fixed inset-0 z-[60] animate-bottomnav-scrim-in bg-[rgba(12,16,24,0.4)]" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        className="fixed inset-x-0 bottom-0 z-[60] max-h-[92dvh] animate-bottomnav-sheet-up overflow-y-auto rounded-t-[26px] bg-surface px-[18px] pt-5 pb-[max(26px,env(safe-area-inset-bottom))] shadow-[0_-20px_40px_-18px_rgba(12,16,24,0.4)]"
      >
        <div className="mx-auto max-w-[430px]">
          <div className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <h2 className="text-[19px] font-extrabold tracking-[-0.02em] text-ink">{heading}</h2>
              <p className="mt-[3px] truncate text-[12.5px] text-faint">{target.groupName ? `In ${target.groupName}` : ' '}</p>
            </span>
            <button
              type="button"
              aria-label="Close"
              onClick={close}
              disabled={phase === 'working'}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[11px] border border-hairline bg-tile text-ink"
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>

          {phase === 'done' ? (
            <>
              <p className="mt-4 text-[14px] leading-relaxed text-muted">
                {name === 'this group' ? 'This group' : name} has unlimited markets and seasons now, for as long as the group exists. Everyone in it gets this, not just you.
              </p>
              <Button variant="accent" size="lg" className="mt-5 w-full" onClick={close}>
                Done
              </Button>
            </>
          ) : (
            <>
              {status && !status.unlocked && (
                <div className="mt-4 flex items-center justify-between rounded-2xl border border-hairline px-[15px] py-3">
                  <span className="text-[13px] font-semibold text-muted">Free markets used</span>
                  <span className="font-mono text-[14px] font-semibold text-ink tabular-nums">
                    {Math.min(status.free_used, status.free_limit)} / {status.free_limit}
                  </span>
                </div>
              )}

              <p className="mt-4 text-[14px] leading-relaxed text-muted">
                Unlock this group for good. One payment, unlimited markets and seasons, for as long as the group exists. Anyone in the group can unlock it, and it covers everyone.
              </p>

              {status?.unlocked ? (
                <p className="mt-4 text-[14px] font-semibold text-ink">This group is already unlocked.</p>
              ) : (
                <div className="mt-5 flex flex-col gap-2.5">
                  {credits > 0 && (
                    <Button variant="accent" size="lg" className="w-full" disabled={busy || !status} onClick={spendCredit}>
                      Use 1 of your <span className="font-mono tabular-nums">{credits}</span> {credits === 1 ? 'credit' : 'credits'}
                    </Button>
                  )}

                  {platform === 'ready' ? (
                    <Button variant={credits > 0 ? 'outline' : 'accent'} size="lg" className="w-full" disabled={busy || !status} onClick={buy}>
                      {phase === 'waiting' ? 'Confirming your purchase…' : <>Unlock for <span className="font-mono tabular-nums">{price ?? '$1.99'}</span></>}
                    </Button>
                  ) : (
                    <p className="rounded-2xl border border-hairline bg-wash px-[15px] py-3 text-[13px] text-muted">
                      {platform === 'update_required'
                        ? 'Update Barbets from the App Store or Google Play to unlock this group.'
                        : 'Unlocking happens in the Barbets app. Open the group there to unlock it.'}
                    </p>
                  )}
                </div>
              )}

              {error && <p className="mt-3 text-[13px] font-semibold text-alert">{error}</p>}
              {notice && <p className="mt-3 text-[13px] text-muted">{notice}</p>}

              {!status?.unlocked && (
                <div className="mt-5 border-t border-rule pt-4">
                  {codeOpen ? (
                    <div className="flex flex-col gap-2.5">
                      <Field
                        label="Code"
                        value={code}
                        onChange={(e) => setCode(e.target.value.toUpperCase())}
                        placeholder="BARBETS-XXXX-XXXX"
                        autoCapitalize="characters"
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono"
                      />
                      <Button variant="primary" size="lg" className="w-full" disabled={busy || !code.trim()} onClick={redeem}>
                        Redeem code
                      </Button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => setCodeOpen(true)} className="text-[13.5px] font-bold text-ink">
                      Have a code?
                    </button>
                  )}
                </div>
              )}

              {platform === 'ready' && !status?.unlocked && (
                <button type="button" onClick={restore} disabled={busy} className="mt-4 block text-[13px] font-semibold text-muted">
                  Restore purchases
                </button>
              )}

              <p className="mt-4 text-[11.5px] leading-relaxed text-faint">
                A one-time purchase through the App Store or Google Play, not a subscription. It unlocks features only: tokens can&apos;t be bought and don&apos;t change. Refunds follow the store&apos;s policy. Deleting the group ends the unlock, and it isn&apos;t refunded.
              </p>
            </>
          )}
        </div>
      </div>
    </>,
    document.body
  );
}
