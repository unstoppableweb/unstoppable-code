'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import type { SettingsPaymentOwner } from '@canopy/protocol/billing';
import { CardBrandIcon } from '@canopy/ui-shared/icons';
import { formatCardLabel, formatExpiry } from '@canopy/ui-shared/lib';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
} from '@canopy/ui-shared/components';
import { AutoTopUpRowLayout, WalletAutoTopUp } from './auto-top-up-summary';
import {
  BalanceSurface,
  type BalanceSurfaceOwner,
} from '../../credits/BalanceSurface';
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
import { withPrivacyClass } from '../account/privacy-class';
import { useAccountDeviceSlots } from '../account/account-device-slots';
import { SETTINGS_LOAD_ERROR_COPY, useSettingsErrorCopy } from '../errors';
import { getCreditsBalance } from '../organization/team-api';
import type {
  BillingSummary,
  BillingSummaryPaymentMethod,
  CreditsSummary,
} from '@canopy/protocol/settings/billing';
import type { SettingsFailure } from '../errors';
import {
  BillingCreditHistory,
  BillingInvoicesSection,
} from './billing-history';

/** The personal wallet: account billing never pays for an organization. */
const PERSONAL_OWNER: SettingsPaymentOwner = { kind: 'personal' };
const PERSONAL_BALANCE_OWNER: BalanceSurfaceOwner = { kind: 'personal' };

type Status = 'loading' | 'ready' | 'error';

/* -------------------------------------------------------------------------- */
/* BillingSection container                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The personal Billing page, as rows: AI Credits (the balance and what was
 * used, with Buy; Automatic top-up; and this device's choice for when a
 * subscription runs out, where the host has one), Payment methods, the
 * routing estimate, and one History list. Every row opens the web where it
 * has to (desktop) or acts in place through the web billing slots.
 */
export function BillingSection(): JSX.Element {
  const client = useSettingsClient();
  const slots = useBillingSettingsSlots();
  const viewerId = useSettingsWorkspaceContext().accountKey;
  // The one-shot top-up or payment modal intent this page was opened with,
  // read by the host's intent controller once the data it gates on is ready.
  const [intentTarget, setIntentTarget] =
    useState<BillingSettingsIntentTarget | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  // The first summary read finished (either way): the intent can be decided.
  const [summarySettled, setSummarySettled] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [reloadSignal, setReloadSignal] = useState(0);

  const reloadSummary = useCallback(async (): Promise<void> => {
    try {
      const body = await client.read('account.billing.summary', {});
      setSummary(body);
    } finally {
      setSummarySettled(true);
    }
  }, [client]);

  const errorCopy = useSettingsErrorCopy('billing:account-summary');
  const refresh = useCallback(async (): Promise<void> => {
    try {
      setError(null);
      await reloadSummary();
      setStatus('ready');
    } catch (err) {
      setStatus('error');
      setError(errorCopy.loadFailure(err));
    }
  }, [reloadSummary, errorCopy]);

  /** Retry a failed first load: back to the skeleton, then read again. */
  const retryLoad = useCallback((): void => {
    setStatus('loading');
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // Defer the initial load out of the synchronous effect body so the fetch's
    // setState does not trigger a cascading render (mirrors SecurityPanel).
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [refresh]);

  const handleCardSaved = useCallback((): void => {
    // Refetch the summary so the payment method row reflects the new card. A
    // failed refetch leaves the previous summary in place rather than erroring
    // the whole page.
    void reloadSummary().catch(() => undefined);
  }, [reloadSummary]);

  /** Browser return and a purchase: re-read wallet, card and history. */
  const refreshAuthoritative = useCallback((): void => {
    void reloadSummary().catch(() => undefined);
    setReloadSignal((current) => current + 1);
  }, [reloadSummary]);

  // A payment-method intent opens the card modal. A retired subscription
  // intent (sent by shipped builds) opens nothing.
  const openCardRequestId =
    intentTarget?.kind === 'payment-method' ? intentTarget.requestId : null;

  return (
    <PaymentArea
      owner={PERSONAL_OWNER}
      canManage
      refresh={refreshAuthoritative}
    >
      <div
        className="flex flex-col gap-10"
        data-testid="account-billing-section"
      >
        {slots !== null ? (
          <slots.IntentController
            viewerId={viewerId}
            owner={PERSONAL_OWNER}
            canManageBilling
            dataReady={summarySettled}
            onTarget={setIntentTarget}
          />
        ) : null}
        {/* A failed handoff only: every row already opens the web. */}
        <PaymentAreaNotice testId="billing-payment-handoff" failuresOnly />

        <AiCreditsSection
          intentTarget={intentTarget}
          reloadSignal={reloadSignal}
          onWalletChanged={refreshAuthoritative}
        />

        <PaymentMethodsSection
          status={status}
          error={error}
          onRetry={retryLoad}
          paymentMethod={summary?.paymentMethod ?? null}
          onCardMutated={handleCardSaved}
          openCardRequestId={openCardRequestId}
        />

        <BillingInvoicesSection reloadSignal={reloadSignal} />
      </div>
    </PaymentArea>
  );
}

/* -------------------------------------------------------------------------- */
/* AI Credits                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The AI Credits section: the balance (with what was used this period),
 * History and Buy, Automatic top-up, and where the host has it, this device's choice for
 * a subscription's usage limit. Self-loads the personal balance and follows
 * the live `credit.pool` signals.
 */
function AiCreditsSection({
  intentTarget,
  reloadSignal,
  onWalletChanged,
}: {
  /** The page's top-up or automatic top-up intent, once read. */
  intentTarget: BillingSettingsIntentTarget | null;
  /** Bumped by browser return: reload silently. */
  reloadSignal: number;
  /** A purchase landed: the page re-reads the card and history too. */
  onWalletChanged: () => void;
}): JSX.Element {
  const client = useSettingsClient();
  const slots = useBillingSettingsSlots();
  const deviceSlots = useAccountDeviceSlots();
  const brandName = useSettingsBrand().displayName;
  const [status, setStatus] = useState<Status>('loading');
  const [summary, setSummary] = useState<CreditsSummary | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const errorCopy = useSettingsErrorCopy('billing:account-credits');

  const load = useCallback(
    async (options?: { silent?: boolean }): Promise<void> => {
      try {
        setError(null);
        setSummary(await getCreditsBalance(client));
        setStatus('ready');
      } catch (err) {
        // A `silent` refetch (realtime signal / post-purchase) that fails keeps
        // the already-rendered summary in place rather than flipping the row
        // to the error state.
        if (!options?.silent) {
          setStatus('error');
          setError(errorCopy.loadFailure(err));
        }
      }
    },
    [client, errorCopy],
  );

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void load();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [load]);

  // Browser return re-reads the authoritative wallet.
  useEffect(() => {
    if (reloadSignal === 0) return;
    void load({ silent: true });
  }, [load, reloadSignal]);

  // The credit top-up grant lands asynchronously on the Stripe webhook, so a
  // refetch right after "Buy credits" usually loses to it. The personal
  // `credit.pool` stream signals when credits land; a signal (or a
  // post-error reconnect) refetches the authoritative balance. A signal is
  // also the only hint an open checkout gets that a processing payment
  // settled: it is passed on as a counter, a reason to read again.
  const [checkoutRefreshSignal, setCheckoutRefreshSignal] = useState(0);
  const refreshFromSignal = useCallback((): void => {
    void load({ silent: true });
    setCheckoutRefreshSignal((current) => current + 1);
  }, [load]);
  // Without inline billing UI (desktop), the host's settings client carries
  // the same signals.
  const creditPoolSubscription =
    slots !== null ? (
      <slots.CreditPoolSubscription
        onSignal={refreshFromSignal}
        onReconnect={refreshFromSignal}
      />
    ) : (
      <SettingsCreditPoolSubscription
        onSignal={refreshFromSignal}
        onReconnect={refreshFromSignal}
      />
    );

  const reloadAfterAutoTopUp = useCallback((): Promise<void> => load(), [load]);

  const purchase =
    summary !== null ? (
      <PaymentAreaCta
        action="top-up"
        testId="billing-buy-credits-handoff"
        inline={
          slots !== null ? (
            <slots.CreditsTopUp
              owner={PERSONAL_OWNER}
              creditPriceUsd={summary.creditPriceUsd}
              onToppedUp={() => {
                void load({ silent: true });
                onWalletChanged();
              }}
              testIdPrefix=""
              variant="secondary"
              intent={
                intentTarget?.kind === 'top-up' ? intentTarget.intent : null
              }
              refreshSignal={checkoutRefreshSignal}
            >
              {({ trigger }) => trigger}
            </slots.CreditsTopUp>
          ) : null
        }
      />
    ) : null;

  return (
    <>
      {creditPoolSubscription}
      <SettingsRowsSection
        // The page is already named AI Credits, so the section names what it
        // leads with, your balance, rather than repeating the page title.
        title="Balance"
        dataTestId="billing-ai-credits"
      >
        {/* The balance leads the section on the page itself, like the
            Account page's header; the settings follow in their box. */}
        <BalanceSurface
          density="row"
          frame="settings"
          summary={status === 'ready' ? summary : null}
          owner={PERSONAL_BALANCE_OWNER}
          purchase={purchase}
          history={<BillingCreditHistory reloadSignal={reloadSignal} />}
          testId="billing-balance-row"
          pending={
            status === 'loading' ? (
              <DelayedLoadingPlaceholder>
                <Skeleton loading label="Loading your balance">
                  <span>1,000 credits. 100 credits used.</span>
                </Skeleton>
              </DelayedLoadingPlaceholder>
            ) : undefined
          }
        >
          {status === 'error' ? (
            <ErrorBanner
              errorSource="ai-credits-card"
              className=""
              error={error?.copy ?? SETTINGS_LOAD_ERROR_COPY}
              details={error?.details}
              onRetry={() => {
                setStatus('loading');
                void load();
              }}
            />
          ) : null}
        </BalanceSurface>
        <SettingsRowsGroup>
          {summary !== null ? (
            <AutoTopUpRowLayout>
              <WalletAutoTopUp
                owner={PERSONAL_OWNER}
                summary={summary}
                canManage
                onSaved={reloadAfterAutoTopUp}
                brandName={brandName}
                openAdjustRequestId={
                  intentTarget?.kind === 'auto-top-up'
                    ? intentTarget.requestId
                    : null
                }
                manageLabel="Manage"
              />
            </AutoTopUpRowLayout>
          ) : null}
          {deviceSlots !== null ? <deviceSlots.UsageLimitRow /> : null}
        </SettingsRowsGroup>
      </SettingsRowsSection>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Payment methods                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The Payment methods section: the saved card ("Visa ····4242", its expiry)
 * or "No card on file", with Add card, the card's manage actions (web) or the
 * handoff (desktop). Without card capture (no Stripe on this web), a saved
 * card shows read-only.
 */
function PaymentMethodsSection({
  status,
  error,
  onRetry,
  paymentMethod,
  onCardMutated,
  openCardRequestId,
}: {
  status: Status;
  error: SettingsFailure | null;
  onRetry: () => void;
  paymentMethod: BillingSummaryPaymentMethod | null;
  onCardMutated: () => void;
  openCardRequestId: string | null;
}): JSX.Element {
  const slots = useBillingSettingsSlots();
  const paymentsAvailable = paymentCaptureAvailable(usePaymentAreaMode());
  const { blockClassName } = useSettingsPrivacy();
  const cardLabel = paymentMethod
    ? formatCardLabel(paymentMethod.brand, paymentMethod.last4)
    : null;

  return (
    <SettingsRowsSection
      title="Payment methods"
      dataTestId="account-billing-payment-methods"
    >
      {status === 'error' ? (
        <ErrorBanner
          errorSource="billing-section"
          className=""
          error={error?.copy ?? SETTINGS_LOAD_ERROR_COPY}
          details={error?.details}
          onRetry={onRetry}
        />
      ) : (
        <SettingsRowsGroup>
          {status === 'loading' ? (
            <DelayedLoadingPlaceholder>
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
                />
              </Skeleton>
            </DelayedLoadingPlaceholder>
          ) : (
            <SettingsRowsRow
              label={
                // The card's network leads the row; with no card on file
                // the same column holds a blank card.
                <SettingsMarkLabel
                  mark={<CardBrandIcon brand={paymentMethod?.brand ?? null} />}
                  markFit="wide"
                  title={
                    cardLabel === null ? (
                      'No card on file'
                    ) : (
                      <span className={withPrivacyClass('', blockClassName)}>
                        {cardLabel}
                      </span>
                    )
                  }
                  subtitle={
                    paymentMethod !== null ? (
                      // The date is the card's, so session replay blocks it
                      // as it does the card's label; the word stays.
                      <>
                        Expires{' '}
                        <span className={withPrivacyClass('', blockClassName)}>
                          {formatExpiry(
                            paymentMethod.expMonth,
                            paymentMethod.expYear,
                          )}
                        </span>
                      </>
                    ) : paymentsAvailable ? (
                      'Add a card to buy credits.'
                    ) : (
                      'Cards are added when you buy credits on the web.'
                    )
                  }
                />
              }
              dataTestId="billing-payment-method"
              control={
                paymentsAvailable ? (
                  <PaymentAreaCta
                    action="payment-method"
                    hasCard={paymentMethod !== null}
                    // The row names the card, so its action needs no noun.
                    label={paymentMethod !== null ? 'Manage' : undefined}
                    testId="billing-manage-payment-method"
                    inline={
                      slots !== null ? (
                        <slots.PersonalPaymentMethodActions
                          paymentMethod={paymentMethod}
                          onCardMutated={onCardMutated}
                          openRequestId={openCardRequestId}
                        />
                      ) : null
                    }
                  />
                ) : null
              }
            />
          )}
        </SettingsRowsGroup>
      )}
    </SettingsRowsSection>
  );
}
