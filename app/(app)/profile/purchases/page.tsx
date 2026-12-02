import Link from 'next/link';
import { createClient, requireUser } from '@/lib/supabase/server';
import { PageHeader } from '@/components/ui/PageHeader';
import { StorePrice } from '@/components/billing/StorePrice';
import { FOUNDER_PACK_PRODUCT_ID, formatMoney, type BillingOverview, type FounderPackPurchase } from '@/lib/billing';

const DATE_FORMAT: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' };

/**
 * /profile/purchases: the founder pack receipt. FounderPackCard lands here with `?new=1` right
 * after a purchase (a thank-you and a Done button), and You's "Group unlocks" row links here later.
 * Amount and currency are the buyer's own (see process_revenuecat_event); while the webhook hasn't
 * filled the amount in yet, the store's current localized price stands in.
 */
export default async function PurchasesPage({ searchParams }: { searchParams: Promise<{ new?: string }> }) {
  const { new: justBought } = await searchParams;
  const supabase = await createClient();
  const user = await requireUser(supabase);

  const [{ data: purchaseRows }, { data: billing }] = await Promise.all([
    supabase.rpc('get_my_founder_pack_purchases'),
    supabase.rpc('get_billing_overview').maybeSingle<BillingOverview>(),
  ]);
  const purchases = (purchaseRows ?? []) as FounderPackPurchase[];
  const credits = purchases.find((p) => !p.refunded)?.credits ?? billing?.founder_pack_credits ?? 0;

  // Before the switch every existing group will be grandfathered; after it, the cutoff is a date.
  const grandfatherLine = billing?.paywall_enforced
    ? `Groups started before ${new Date(billing.grandfather_cutoff).toLocaleDateString('en-US', DATE_FORMAT)} are already unlocked for free.`
    : 'Groups that already exist will stay unlocked for free.';

  return (
    <main className="mx-auto max-w-lg px-5 py-8">
      <PageHeader title="Founder pack" backHref="/profile" backLabel="Profile" />

      {purchases.length === 0 ? (
        <p className="mt-8 text-center text-[14px] text-muted">No founder pack purchases on this account yet.</p>
      ) : (
        <>
          <div className="mt-7 flex flex-col items-center text-center">
            <span className="flex h-14 w-14 animate-bet-check-circle items-center justify-center rounded-full bg-ink text-on-ink">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path className="animate-bet-check-mark" d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            </span>
            <h1 className="mt-4 text-[26px] font-extrabold tracking-[-0.02em] text-ink">You&apos;re a founder.</h1>
            <p className="mt-2 max-w-[300px] text-[14px] leading-relaxed text-muted">
              Thanks for backing Barbets early. Your <span className="font-mono font-semibold text-ink tabular-nums">{credits}</span> group unlocks
              are in your account.
            </p>
          </div>

          {purchases.map((p) => (
            <div key={p.purchased_at} className="mt-6 overflow-hidden rounded-[24px] border border-hairline bg-surface">
              <ReceiptRow label="Item">
                <span className="text-[13.5px] font-bold">Founder pack</span>
              </ReceiptRow>
              <ReceiptRow label="Group unlocks">
                <span className="font-mono text-[14px] font-semibold tabular-nums">{p.credits}</span>
              </ReceiptRow>
              <ReceiptRow label="Paid">
                <span className="font-mono text-[14px] font-semibold tabular-nums">
                  {p.amount_cents != null && p.currency ? formatMoney(p.amount_cents, p.currency) : <StorePrice userId={user.id} productId={FOUNDER_PACK_PRODUCT_ID} />}
                </span>
              </ReceiptRow>
              <ReceiptRow label="Date" last={!p.refunded}>
                <span className="font-mono text-[13px] font-medium">{new Date(p.purchased_at).toLocaleDateString('en-US', DATE_FORMAT)}</span>
              </ReceiptRow>
              {p.refunded && (
                <ReceiptRow label="Status" last>
                  <span className="text-[13.5px] font-bold text-alert">Refunded</span>
                </ReceiptRow>
              )}
            </div>
          ))}

          <div className="mt-3.5 rounded-[20px] border border-hairline bg-surface px-[18px] py-4">
            <p className="text-[13.5px] font-bold text-ink">How unlocks work</p>
            <ul className="mt-2 list-disc space-y-1 pl-[18px] text-[13px] leading-[1.55] text-muted">
              <li>{grandfatherLine}</li>
              <li>Use one on any new group for unlimited markets and seasons.</li>
              <li>They never expire.</li>
            </ul>
          </div>

          {justBought && (
            <Link href="/groups" className="mt-8 flex h-[52px] items-center justify-center rounded-[14px] bg-ink text-[15px] font-bold text-surface">
              Done
            </Link>
          )}
          <p className="mt-3 text-center text-[12px] text-muted">You can find this receipt any time on the You tab.</p>
        </>
      )}
    </main>
  );
}

function ReceiptRow({ label, last, children }: { label: string; last?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex items-baseline justify-between px-[18px] py-3.5 text-ink ${last ? '' : 'border-b border-row-rule'}`}>
      <span className="text-[13px] text-muted">{label}</span>
      {children}
    </div>
  );
}
