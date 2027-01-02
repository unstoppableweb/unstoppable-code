'use client';

import {
  useCallback,
  useEffect,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  BillingHistoryTable as SharedBillingHistoryTable,
  BusyLabel,
  Button,
  CreditLedgerTable as SharedCreditLedgerTable,
  DelayedLoadingPlaceholder,
  EMPTY_CREDIT_POOL_COPY,
  EmptyState,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { formatCardLabel, formatExpiry } from '@canopy/ui-shared/lib';
import type { AiCreditsLedgerEntry } from '@canopy/protocol';
import type { SettingsPaymentOwner } from '@canopy/protocol/billing';
import type {
  ChargeHistoryItem,
  CreditsSummary,
  InvoicePage,
  PaymentMethodSummary,
} from '@canopy/protocol/settings/billing';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { formatPlanDate } from '@canopy/protocol/settings/plan-display';
import { SettingsCard } from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  AI_CREDIT_POOL_SUBTITLE,
  AI_CREDIT_POOL_TITLE,
  BillingCardBodySkeleton,
  BillingTransactionsSkeleton,
} from './billing-card-body-skeleton';
import { InvoicesSection, INVOICES_PAGE_LIMIT } from './invoices-section';
import { WalletAutoTopUp } from './auto-top-up-summary';
import { BalanceSurface } from '../../credits/BalanceSurface';
import {
  useBillingSettingsSlots,
  type BillingSettingsIntentTarget,
} from './billing-settings-slots';
import { SettingsCreditPoolSubscription } from './settings-credit-pool-subscription';
import {
  PaymentArea,
  PaymentAreaCta,
  PaymentAreaNotice,
  paymentCaptureAvailable,
  usePaymentAreaMode,
} from './PaymentArea';
import {
  useSettingsBrand,
  useSettingsClient,
  useSettingsPrivacy,
  useSettingsWorkspaceContext,
} from '../host';
import { useSettingsLoadFailure } from '../errors';
import { withPrivacyClass } from '../account/privacy-class';
import {
  getCreditsBalance,
  getCreditsLedger,
  getOrgBillingSummary,
  getOrgChargeHistory,
  getOrgInvoices,
} from '../organization/team-api';
import type { SettingsFailure } from '../errors';
import { Divider } from '@canopy/ui-shared/components';

interface TeamBillingSectionProps {
  detail: OrganizationDetail;
  onBillingChanged?: () => void;
}

interface CardDisplay {
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

export function TeamBillingSection({
  detail,
  onBillingChanged,
}: TeamBillingSectionProps): JSX.Element {
  const orgId = detail.id;
  const isOwner = detail.viewerRole === 'OWNER';
  const client = useSettingsClient();
  const slots = useBillingSettingsSlots();
  const paymentMode = usePaymentAreaMode();
  const paymentsAvailable = paymentCaptureAvailable(paymentMode);
  const brandName = useSettingsBrand().displayName;
  const viewerId = useSettingsWorkspaceContext().accountKey;
  const [intentTarget, setIntentTarget] =
    useState<BillingSettingsIntentTarget | null>(null);
  const owner = useOrganizationOwner(orgId);

  const [card, setCard] = useState<CardDisplay | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [creditsReloadSignal, setCreditsReloadSignal] = useState(0);
  const [historyReloadSignal, setHistoryReloadSignal] = useState(0);
  const loadError = useSettingsLoadFailure('billing:organization-summary');

  const loadSummary = useCallback(
    async (options?: { silent?: boolean }): Promise<void> => {
      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const next = await getOrgBillingSummary(client, orgId);
        setCard(next.paymentMethod);
      } catch (err) {
        setError(loadError(err));
      } finally {
        setLoading(false);
      }
    },
    [client, orgId, loadError],
  );

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const handleCardSaved = (next: PaymentMethodSummary): void => {
    setCard(next);
    onBillingChanged?.();
    void loadSummary();
  };

  const handleCardRemoved = (): void => {
    setCard(null);
    onBillingChanged?.();
    void loadSummary();
  };

  const refreshAuthoritative = useCallback((): void => {
    void loadSummary({ silent: true });
    setCreditsReloadSignal((current) => current + 1);
    setHistoryReloadSignal((current) => current + 1);
  }, [loadSummary]);

  const openCardRequestId =
    isOwner && intentTarget?.kind === 'payment-method'
      ? intentTarget.requestId
      : null;

  return (
    <PaymentArea
      owner={owner}
      canManage={isOwner}
      refresh={refreshAuthoritative}
    >
      <div className="flex flex-col gap-6" data-testid="team-billing-section">
        {slots !== null ? (
          <slots.IntentController
            viewerId={viewerId}
            owner={owner}
            canManageBilling={isOwner}
            dataReady={!loading}
            onTarget={setIntentTarget}
          />
        ) : null}
        <PaymentAreaNotice testId="team-billing-payment-handoff" />
        <ErrorBanner
          errorSource="team-billing-load"
          className=""
          error={error?.copy}
          details={error?.details}
          onRetry={() => void loadSummary()}
        />

        <AiCreditPoolCard
          orgId={orgId}
          owner={owner}
          isOwner={isOwner}
          brandName={brandName}
          intentTarget={intentTarget}
          reloadSignal={creditsReloadSignal}
        />
        <BillingHistoryCard
          orgId={orgId}
          isOwner={isOwner}
          card={card}
          paymentsAvailable={paymentsAvailable}
          onSaved={handleCardSaved}
          onRemoved={handleCardRemoved}
          openCardRequestId={openCardRequestId}
          reloadSignal={historyReloadSignal}
        />
      </div>
    </PaymentArea>
  );
}

function useOrganizationOwner(orgId: string): SettingsPaymentOwner {
  const [owner, setOwner] = useState<SettingsPaymentOwner>(() => ({
    kind: 'organization',
    organizationId: orgId,
  }));
  if (owner.kind !== 'organization' || owner.organizationId !== orgId) {
    setOwner({ kind: 'organization', organizationId: orgId });
  }
  return owner;
}

interface PaymentMethodSubcardProps {
  orgId: string;
  isOwner: boolean;
  card: CardDisplay | null;
  paymentsAvailable: boolean;
  onSaved: (summary: PaymentMethodSummary) => void;
  onRemoved: () => void;
  openCardRequestId: string | null;
}

function cardLabel(card: CardDisplay): string {
  if (card.brand && card.last4) {
    return formatCardLabel(card.brand, card.last4);
  }
  return card.last4 ? `···· ${card.last4}` : 'Card on file';
}

function PaymentMethodSubcard({
  orgId,
  isOwner,
  card,
  paymentsAvailable,
  onSaved,
  onRemoved,
  openCardRequestId,
}: PaymentMethodSubcardProps): JSX.Element {
  const slots = useBillingSettingsSlots();
  const paymentMode = usePaymentAreaMode();
  const { blockClassName } = useSettingsPrivacy();
  const hasCard = card !== null && card.last4 !== null;
  const canManage = isOwner && paymentsAvailable;

  const layout = (actions: ReactNode, after: ReactNode): JSX.Element => (
    <div>
      <div className="pb-4" data-testid="team-billing-payment-method-card">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-s font-medium fg-primary">Payment method</p>
            {hasCard && card ? (
              <p
                className={withPrivacyClass(
                  'pt-1 text-s fg-primary',
                  blockClassName,
                )}
                data-testid="team-billing-card-summary"
              >
                {cardLabel(card)}
                {card.expMonth !== null && card.expYear !== null
                  ? `, exp ${formatExpiry(card.expMonth, card.expYear)}`
                  : ''}
              </p>
            ) : (
              <p className="pt-1 text-s fg-secondary">No card on file.</p>
            )}
          </div>

          {actions}
        </div>

        {after}
      </div>
      <Divider />
    </div>
  );

  if (!canManage) return layout(null, null);
  if (paymentMode.kind === 'handoff') {
    return layout(
      <PaymentAreaCta
        action="payment-method"
        hasCard={hasCard}
        testId="team-billing-manage-payment-method"
      />,
      null,
    );
  }
  if (slots === null) return layout(null, null);
  return (
    <slots.OrganizationPaymentMethodActions
      organizationId={orgId}
      hasCard={hasCard}
      cardLabel={card ? cardLabel(card) : null}
      onSaved={onSaved}
      onRemoved={onRemoved}
      openRequestId={openCardRequestId}
    >
      {({ actions, after }) => layout(actions, after)}
    </slots.OrganizationPaymentMethodActions>
  );
}

interface BillingHistoryCardProps {
  orgId: string;
  isOwner: boolean;
  card: CardDisplay | null;
  paymentsAvailable: boolean;
  onSaved: (summary: PaymentMethodSummary) => void;
  onRemoved: () => void;
  openCardRequestId: string | null;
  reloadSignal: number;
}

function BillingHistoryCard({
  orgId,
  isOwner,
  card,
  paymentsAvailable,
  onSaved,
  onRemoved,
  openCardRequestId,
  reloadSignal,
}: BillingHistoryCardProps): JSX.Element {
  const client = useSettingsClient();
  const [charges, setCharges] = useState<ChargeHistoryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [failedCursor, setFailedCursor] = useState<string | null>(null);
  const loadError = useSettingsLoadFailure('billing:organization-history');

  const loadPage = useCallback(
    async (cursor: string | null): Promise<void> => {
      if (cursor === null) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      try {
        const page = await getOrgChargeHistory(
          client,
          orgId,
          cursor === null ? {} : { cursor },
        );
        setCharges((prev) =>
          cursor === null ? page.charges : [...prev, ...page.charges],
        );
        setNextCursor(page.nextCursor);
      } catch (err) {
        setFailedCursor(cursor);
        setError(loadError(err));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [client, orgId, loadError],
  );

  useEffect(() => {
    void loadPage(null);
  }, [loadPage, reloadSignal]);

  const loadInvoicePage = useCallback(
    (cursor: string | null): Promise<InvoicePage> =>
      getOrgInvoices(client, orgId, { limit: INVOICES_PAGE_LIMIT, cursor }),
    [client, orgId],
  );
  const invoiceHref = useCallback(
    (invoice: { id: string }): string =>
      `/organization/${encodeURIComponent(orgId)}/billing/invoices/${encodeURIComponent(invoice.id)}`,
    [orgId],
  );

  const hasCard = card !== null && card.last4 !== null;
  const showTransactions = charges.length > 0;
  const showCard =
    hasCard ||
    showTransactions ||
    error !== null ||
    (openCardRequestId !== null && paymentsAvailable);
  const showPaymentSubcard = paymentsAvailable || hasCard;

  if (!showCard) {
    return <></>;
  }

  return (
    <SettingsCard
      title="Billing history"
      subtitle="Past payments and receipts for this organization, in USD."
      testId="team-billing-history-card"
    >
      <div className="flex flex-col gap-4">
        <ErrorBanner
          errorSource="billing-history-card"
          className=""
          error={error?.copy}
          details={error?.details}
          onRetry={() => void loadPage(failedCursor)}
        />

        {showPaymentSubcard ? (
          <PaymentMethodSubcard
            orgId={orgId}
            isOwner={isOwner}
            card={card}
            paymentsAvailable={paymentsAvailable}
            onSaved={onSaved}
            onRemoved={onRemoved}
            openCardRequestId={openCardRequestId}
          />
        ) : null}

        <InvoicesSection
          loadPage={loadInvoicePage}
          hrefFor={invoiceHref}
          testId="team-billing-invoices"
        />

        {loading && !showTransactions ? (
          <BillingTransactionsSkeleton />
        ) : showTransactions ? (
          <div data-testid="team-billing-transactions">
            <p className="text-s font-medium fg-primary">Transactions</p>
            <div className="pt-2">
              <SharedBillingHistoryTable
                charges={charges}
                formatDate={formatPlanDate}
              />
            </div>
            {nextCursor !== null ? (
              <div className="pt-3 empty:hidden">
                <Button
                  size="compact"
                  disabled={loadingMore}
                  aria-busy={loadingMore}
                  onClick={() => void loadPage(nextCursor)}
                  data-testid="team-billing-history-load-more"
                >
                  <BusyLabel busy={loadingMore}>Load more</BusyLabel>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsCard>
  );
}

function AiCreditPoolCard({
  orgId,
  owner,
  isOwner,
  brandName,
  intentTarget,
  reloadSignal,
}: {
  orgId: string;
  owner: SettingsPaymentOwner;
  isOwner: boolean;
  brandName: string;
  intentTarget: BillingSettingsIntentTarget | null;
  reloadSignal: number;
}): JSX.Element {
  const client = useSettingsClient();
  const slots = useBillingSettingsSlots();
  const paymentMode = usePaymentAreaMode();
  const [summary, setSummary] = useState<CreditsSummary | null>(null);
  const [entries, setEntries] = useState<AiCreditsLedgerEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const loadError = useSettingsLoadFailure('billing:organization-credits');

  const load = useCallback(
    async (options?: { silent?: boolean }): Promise<void> => {
      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const [nextSummary, ledger] = await Promise.all([
          getCreditsBalance(client, orgId),
          getCreditsLedger(client, orgId),
        ]);
        setSummary(nextSummary);
        setEntries(ledger.entries);
      } catch (err) {
        setError(loadError(err));
      } finally {
        setLoading(false);
      }
    },
    [client, orgId, loadError],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (reloadSignal === 0) return;
    void load({ silent: true });
  }, [load, reloadSignal]);

  const [checkoutRefreshSignal, setCheckoutRefreshSignal] = useState(0);
  const refreshFromSignal = useCallback((): void => {
    void load({ silent: true });
    setCheckoutRefreshSignal((current) => current + 1);
  }, [load]);
  const creditPoolSubscription =
    slots !== null ? (
      <slots.CreditPoolSubscription
        organizationId={orgId}
        onSignal={refreshFromSignal}
        onReconnect={refreshFromSignal}
      />
    ) : (
      <SettingsCreditPoolSubscription
        organizationId={orgId}
        onSignal={refreshFromSignal}
        onReconnect={refreshFromSignal}
      />
    );

  const reloadAfterAutoTopUp = useCallback((): Promise<void> => load(), [load]);

  const neverFunded =
    summary !== null && summary.balanceCredits === 0 && entries.length === 0;

  const renderCard = (purchase: ReactNode): JSX.Element => (
    <SettingsCard
      title={AI_CREDIT_POOL_TITLE}
      subtitle={AI_CREDIT_POOL_SUBTITLE}
      testId="team-billing-ai-credits"
    >
      <>
        <ErrorBanner
          errorSource="team-billing-change-payment"
          error={error?.copy}
          details={error?.details}
          onRetry={() => void load()}
        />

        {loading ? (
          <DelayedLoadingPlaceholder>
            <BillingCardBodySkeleton
              autoTopUp={slots !== null || paymentMode.kind === 'handoff'}
            />
          </DelayedLoadingPlaceholder>
        ) : summary === null ? (
          <p className="text-s fg-secondary">
            No AI Credits details available.
          </p>
        ) : (
          <BalanceSurface
            density="card"
            summary={summary}
            owner={{ kind: 'organization', canFund: isOwner }}
            purchase={purchase}
            testIdPrefix="team-"
            empty={
              neverFunded
                ? {
                    title: EMPTY_CREDIT_POOL_COPY.title,
                    subtitle: EMPTY_CREDIT_POOL_COPY.message,
                  }
                : undefined
            }
            autoTopUp={
              <WalletAutoTopUp
                owner={owner}
                summary={summary}
                canManage={isOwner}
                onSaved={reloadAfterAutoTopUp}
                brandName={brandName}
                orgVariant
                testIdPrefix="team-"
                openAdjustRequestId={
                  intentTarget?.kind === 'auto-top-up'
                    ? intentTarget.requestId
                    : null
                }
              />
            }
          >
            <div className="pt-4" data-testid="team-billing-ai-credits-ledger">
              <p className="text-s font-medium fg-primary">Activity</p>
              {entries.length === 0 ? (
                <EmptyState
                  title="No activity yet."
                  subtitle="Purchases and usage appear here once the pool is active."
                />
              ) : (
                <div className="pt-2">
                  <SharedCreditLedgerTable
                    entries={entries}
                    formatDate={formatPlanDate}
                  />
                </div>
              )}
            </div>
          </BalanceSurface>
        )}
      </>
    </SettingsCard>
  );

  if (paymentMode.kind === 'handoff') {
    return (
      <>
        {creditPoolSubscription}
        {renderCard(
          <PaymentAreaCta
            action="top-up"
            testId="team-billing-buy-credits-handoff"
          />,
        )}
      </>
    );
  }
  if (slots === null) return renderCard(null);

  return (
    <>
      {creditPoolSubscription}
      <slots.CreditsTopUp
        owner={owner}
        creditPriceUsd={summary?.creditPriceUsd}
        onToppedUp={() => void load({ silent: true })}
        testIdPrefix="team-"
        variant="secondary"
        intent={
          isOwner && intentTarget?.kind === 'top-up'
            ? intentTarget.intent
            : null
        }
        refreshSignal={checkoutRefreshSignal}
      >
        {({ trigger }) => renderCard(trigger)}
      </slots.CreditsTopUp>
    </>
  );
}
