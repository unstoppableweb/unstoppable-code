import type { JSX } from 'react';
import {
  AI_CREDITS_PURCHASE_LABEL,
  BillingHistoryTable,
  Button,
  CreditLedgerTable,
  DelayedLoadingPlaceholder,
  Skeleton,
  type BillingHistoryCharge,
} from '@canopy/ui-shared/components';
import { SettingsCard } from '@canopy/ui-shared/components/settings/SettingsCard';
import type { AiCreditsLedgerEntry } from '@canopy/protocol';
import { BillingTogglePanel } from './billing-toggle-panel';

/**
 * Loading states for the billing cards whose titles are already on screen
 * while their figures load. Each renders the card body's own markup with
 * sample figures inside `Skeleton`, so skullet measures it into bars and the
 * loaded body replaces the skeleton in place. The card's own chrome holds
 * the shape, so there is no second border. The samples never show: skullet
 * draws over them, unseen and inert. The bodies' live parts (payment slots,
 * the payment-area handoff) need services a skeleton must not reach, so the
 * samples repeat their markup rather than mounting them.
 */

const noop = (): void => undefined;

const sampleDate = (iso: string): string => iso.slice(0, 10);

const SAMPLE_CHARGES: BillingHistoryCharge[] = [
  {
    id: 'sample-charge-1',
    kind: 'CREDITS',
    status: 'SUCCEEDED',
    amountUsd: 20,
    description: 'Credits',
    cardBrand: 'visa',
    cardLast4: '4242',
    createdAt: '2027-01-01T00:00:00.000Z',
  },
  {
    id: 'sample-charge-2',
    kind: 'CREDITS',
    status: 'SUCCEEDED',
    amountUsd: 10,
    description: 'Credits',
    cardBrand: 'visa',
    cardLast4: '4242',
    createdAt: '2026-12-01T00:00:00.000Z',
  },
];

const SAMPLE_LEDGER: AiCreditsLedgerEntry[] = [
  {
    id: 'sample-entry-1',
    createdAt: '2027-01-02T00:00:00.000Z',
    credits: -40,
    description: 'Usage',
  },
  {
    id: 'sample-entry-2',
    createdAt: '2027-01-01T00:00:00.000Z',
    credits: 1000,
    description: 'Purchase',
  },
];

export const AI_CREDIT_POOL_TITLE = 'AI Credits pool';
/**
 * The pool's subtitle. A turn spends the member's own wallet first and then
 * the pool of the organization that owns the work (CAN-3463).
 */
export const AI_CREDIT_POOL_SUBTITLE =
  "Shared AI Credits for this organization's work, used after a member's own run out.";

/**
 * A funded pool as the loaded card lays it out (`BalanceSurface`'s card):
 * the balance beside its top-up button, the month's usage, the automatic
 * top-up panel where the host shows one, then the Activity ledger.
 */
function SampleBody({ autoTopUp }: { autoTopUp: boolean }): JSX.Element {
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-lg font-semibold fg-primary">1,250 credits</p>
        </div>
        <Button size="compact" variant="secondary" onClick={noop}>
          {AI_CREDITS_PURCHASE_LABEL}
        </Button>
      </div>
      <p className="pt-3 text-xs fg-secondary">300 credits used this month</p>
      {autoTopUp ? (
        <BillingTogglePanel
          testId="sample-auto-top-up"
          toggleTestId="sample-auto-top-up-toggle"
          title="Automatic top-up"
          description="Automatically buy credits to keep your team going when you run low."
          checked={false}
          ariaLabel="Toggle automatic credit top-up"
          disabled
          onToggle={noop}
          error={null}
        />
      ) : null}
      <div className="pt-4">
        <p className="text-s font-medium fg-primary">Activity</p>
        <div className="pt-2">
          <CreditLedgerTable entries={SAMPLE_LEDGER} formatDate={sampleDate} />
        </div>
      </div>
    </>
  );
}

/**
 * The body of the AI Credits pool card while its figures load. Announces
 * "Loading" to assistive technology only. `autoTopUp`: the host shows the
 * automatic top-up panel (`WalletAutoTopUp` renders one).
 */
export function BillingCardBodySkeleton({
  autoTopUp,
}: {
  readonly autoTopUp: boolean;
}): JSX.Element {
  return (
    <Skeleton loading testId="settings-skeleton-card-body">
      <SampleBody autoTopUp={autoTopUp} />
    </Skeleton>
  );
}

/** The whole AI Credits pool card before the page loads. */
export function AiCreditPoolCardSkeleton({
  autoTopUp,
}: {
  readonly autoTopUp: boolean;
}): JSX.Element {
  return (
    <SettingsCard
      title={AI_CREDIT_POOL_TITLE}
      subtitle={AI_CREDIT_POOL_SUBTITLE}
    >
      <BillingCardBodySkeleton autoTopUp={autoTopUp} />
    </SettingsCard>
  );
}

/** The transactions table while the first page of charges loads. */
export function BillingTransactionsSkeleton(): JSX.Element {
  return (
    <DelayedLoadingPlaceholder>
      <Skeleton
        loading
        label="Loading transactions"
        testId="settings-skeleton-table"
      >
        <div className="flex flex-col gap-2">
          <p className="text-s font-medium fg-primary">Transactions</p>
          <BillingHistoryTable
            charges={SAMPLE_CHARGES}
            formatDate={sampleDate}
          />
        </div>
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}
