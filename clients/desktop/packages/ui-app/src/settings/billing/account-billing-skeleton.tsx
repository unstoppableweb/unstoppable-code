'use client';

import type { JSX } from 'react';
import type { InvoiceListItem } from '@canopy/protocol/settings/billing';
import { CardBrandIcon } from '@canopy/ui-shared/icons';
import {
  AI_CREDITS_PURCHASE_LABEL,
  Button,
  SKELETON_KEEP,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
} from '@canopy/ui-shared/components';
import { InvoiceRowView } from './invoice-row';
import { BalanceSettingsRowLayout } from './balance-settings-row-layout';

// The personal Billing page's loading states, with sample figures inside
// `Skeleton`. The live rows mount payment controls, the purchase provider and
// the host's billing slots, which a skeleton must not reach, so the samples
// draw the rows' layouts (or their markup, for the plain rows) with plain
// buttons instead of mounting them.

const noop = (): void => undefined;

/**
 * The balance at the head of the Balance section, drawn by the loaded row's
 * layout with a sample wallet and plain buttons for History and Buy.
 */
export function BalanceRowSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading your balance">
      <BalanceSettingsRowLayout
        summary={{
          balanceCredits: 1250,
          allotmentTotalCredits: 1000,
          usedThisCycleCredits: 300,
          nextAllotmentAt: '2026-01-01T12:00:00.000Z',
        }}
        usedLabel={null}
        actions={
          <>
            <Button size="compact" variant="ghost" onClick={noop}>
              History
            </Button>
            <Button size="compact" onClick={noop}>
              {AI_CREDITS_PURCHASE_LABEL}
            </Button>
          </>
        }
      />
    </Skeleton>
  );
}

/** The Automatic top-up row while the wallet loads: its name as itself. */
export function AutoTopUpRowSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading automatic top-up">
      <SettingsRowsRow
        label={<span {...SKELETON_KEEP}>Automatic top-up</span>}
        description="Buy more credits when the balance runs low."
        control={
          <Button size="compact" onClick={noop}>
            Manage
          </Button>
        }
      />
    </Skeleton>
  );
}

/** The saved card's row while the billing summary loads. */
export function PaymentMethodRowSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading your payment method">
      <SettingsRowsRow
        label={
          <SettingsMarkLabel
            mark={<CardBrandIcon brand="visa" />}
            markFit="wide"
            title="Visa ····4242"
            subtitle="Expires 12/30"
          />
        }
        control={
          <Button size="compact" onClick={noop}>
            Manage
          </Button>
        }
      />
    </Skeleton>
  );
}

function sampleInvoice(
  id: string,
  number: string,
  periodStart: string,
  periodEnd: string,
  isCurrent: boolean,
): InvoiceListItem {
  return {
    id,
    number,
    issuedAt: periodEnd,
    periodStart,
    periodEnd,
    currency: 'usd',
    status: 'PAID',
    isCurrent,
    totalUsd: 20,
    amountPaidUsd: 20,
    lineItemCount: 1,
    cardBrand: null,
    cardLast4: null,
  };
}

/** A full first page of invoices (`INVOICES_PAGE_LIMIT`, three). */
const SAMPLE_INVOICES: readonly InvoiceListItem[] = [
  sampleInvoice(
    '2026-03-01',
    'INV-20260301',
    '2026-03-01T00:00:00.000Z',
    '2026-04-01T00:00:00.000Z',
    true,
  ),
  sampleInvoice(
    '2026-02-01',
    'INV-20260201',
    '2026-02-01T00:00:00.000Z',
    '2026-03-01T00:00:00.000Z',
    false,
  ),
  sampleInvoice(
    '2026-01-01',
    'INV-20260101',
    '2026-01-01T00:00:00.000Z',
    '2026-02-01T00:00:00.000Z',
    false,
  ),
];

/** The Invoices section's rows while the first page loads. */
export function InvoiceRowsSkeleton(): JSX.Element {
  return (
    <Skeleton loading label="Loading your invoices">
      <SettingsRowsGroup>
        {SAMPLE_INVOICES.map((invoice) => (
          <InvoiceRowView key={invoice.id} invoice={invoice} onOpen={noop} />
        ))}
      </SettingsRowsGroup>
    </Skeleton>
  );
}

/**
 * `/account/billing` before it loads, section for section: Balance with its
 * automatic top-up row, Payment methods, then Invoices.
 */
export function accountBillingLoadingBody(): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      <SettingsRowsSection title="Balance">
        <BalanceRowSkeleton />
        <SettingsRowsGroup>
          <AutoTopUpRowSkeleton />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      <SettingsRowsSection title="Payment methods">
        <SettingsRowsGroup>
          <PaymentMethodRowSkeleton />
        </SettingsRowsGroup>
      </SettingsRowsSection>
      <SettingsRowsSection title="Invoices">
        <InvoiceRowsSkeleton />
      </SettingsRowsSection>
    </div>
  );
}
