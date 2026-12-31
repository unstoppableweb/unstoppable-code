import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type {
  AgentProviderType,
  NativeAiCreditsAvailability,
} from '@canopy/desktop-shared/types';
import { buildBillingTopUpIntentPath } from '@canopy/protocol/billing';
import { openSettingsPathOrWeb } from '@/lib/navigation/settings-destinations';
import { resolveAiCreditsCoverage } from '@/lib/openBillingPage';
import { getModelCatalogProviderLabel } from '@canopy/ui-shared';
import {
  ComposerNoticeClaimed,
  useComposerNoticeRankedSlot,
} from '@canopy/ui-shared/components';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  AI_CREDITS_PURCHASE_LABEL,
  AI_CREDITS_REOPEN_BILLING_LABEL,
  MESSAGE_QUEUED_TITLE,
  QUEUED_MESSAGE_CREDITS_ARRIVED_COPY,
  NO_PROVIDER_COPY,
  NoticeButton,
  POLICY_BILLING_DEAD_END_COPY,
  POLICY_ONLY_DEAD_END_COPY,
  connectProviderLabel,
  CREDITS_ONLY_DEAD_END_COPY,
  FAILED_TURN_COPY,
  INTERRUPTED_TURN_CONTINUE_COPY,
  INTERRUPTED_TURN_COPY,
  continueWithLabel,
  readyProviderMessage,
  signedOutTurnMessage,
  type CreditsRecoveryCopy,
} from '@canopy/ui-shared/components';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';
import { CreditsRowPendingAction } from '@canopy/ui-app/providers';
import type { CreditsPromptCondition } from '@canopy/app-state/billing/credits';
import {
  GetAiCreditsCta,
  type GetAiCreditsHandoffState,
} from './GetAiCreditsCta';
import type { AiCreditsCheckFeedbackKind } from '@canopy/ui-shared';
import {
  useAiCreditsWalletKey,
  useChatTargetAiCreditsScope,
} from '@/lib/aiCreditsScope';
import {
  selectAiCreditsHandoff,
  useAiCreditsHandoffStore,
} from '@/stores/aiCreditsHandoffStore';
import {
  clearAiCreditsArrival,
  markAiCreditsArrivalRouted,
  selectAiCreditsArrivalEvidence,
  selectAiCreditsArrivalForChat,
  useAiCreditsArrivalStore,
  type AiCreditsArrivalOrigin,
} from '@/lib/aiCreditsArrivalConfirmation';
import {
  chatBannerKey,
  useNoBillingSourceSignal,
  type ChatBannerTarget,
  type NoBillingSourceSignal,
} from '@/stores/aiCreditsBannerStore';
import {
  trackCreditsRecoveryClick,
  type CreditsRecoveryTrigger,
} from '@/lib/creditsRecoveryTelemetry';
import { CreditsRecoveryView } from './CreditsRecoveryView';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import {
  DesktopProviderChoiceDialog,
  useDesktopProviderChoice,
} from './providerChoice/DesktopProviderChoice';
import {
  desktopCreditsBalance,
  type DesktopChoiceRow,
  type DesktopProviderChoiceContext,
} from './providerChoice/providerChoiceFacts';
import type { ProviderModelAvailability } from '@/hooks/useProviderAvailability';
import type { BillingLane } from '@canopy/desktop-shared/lib/default-model-lane';

const ARRIVAL_ORIGINS: readonly AiCreditsArrivalOrigin[] = [
  'no-billing-source',
  'model-picker',
];

const reportedSignedOutArrivals = new Set<string>();

const CONTACT_ADMIN_OWNER: CreditsNoticeOwner = {
  kind: 'organization',
  canFund: false,
  creditPool: true,
};
const BUYER_OWNER: CreditsNoticeOwner = { kind: 'personal' };
const ARRIVAL_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

export interface NoBillingSourceBannerProps {
  provider: AgentProviderType;
  providerChoice?: DesktopProviderChoiceContext;
  queuedCreditHeld?: boolean;
  queuedHeldUntilRetry?: boolean;
  interruptedTurn?: boolean;
  hasSendableDraft: boolean;
  availability: ProviderModelAvailability;
  target?: ChatBannerTarget | null;
  persistedRefusal?: NoBillingSourceSignal | null;
  gatewayOnlyModel?: boolean;
  effectiveBillingFramework?: 'subscription' | 'ai-credits' | null;
  noDispatchableModel?: {
    missing: 'billing-lane' | 'policy-allowance' | 'both';
    lanesNeeded?: readonly BillingLane[];
    policyRestricted?: boolean;
    hasPolicyAllowedLane?: boolean;
  } | null;
  turnActive?: boolean;
  aiCreditsCardVisible?: boolean;
  aiCreditsCardExpected?: boolean;
  signedOutNoSource?: boolean;
  signedOutSendRefused?: boolean;
  onCreditsArrived?: () => boolean;
  recoveryRequest?: number;
}

export function NoBillingSourceBanner({
  provider,
  queuedCreditHeld = false,
  queuedHeldUntilRetry = false,
  interruptedTurn = false,
  hasSendableDraft,
  availability,
  target = null,
  persistedRefusal,
  gatewayOnlyModel = false,
  effectiveBillingFramework = null,
  noDispatchableModel = null,
  turnActive = false,
  aiCreditsCardVisible = false,
  aiCreditsCardExpected = false,
  signedOutNoSource = false,
  signedOutSendRefused = false,
  onCreditsArrived,
  recoveryRequest = 0,
  providerChoice: providerChoiceContext,
}: NoBillingSourceBannerProps): JSX.Element | null {
  const [nativeAvailability, setNativeAvailability] =
    useState<NativeAiCreditsAvailability | null>(null);
  const [coverageSettled, setCoverageSettled] = useState(false);
  const isGuest = useIsGuestCredential();
  const [loginOpen, setLoginOpen] = useState(false);
  const [handoff, setHandoff] = useState<{
    readonly state: GetAiCreditsHandoffState;
    readonly chatKey: string | null;
  } | null>(null);
  const liveRefusal = useNoBillingSourceSignal(
    persistedRefusal === undefined ? target : null,
  );
  const runtimeSignal =
    persistedRefusal === undefined ? liveRefusal : persistedRefusal;
  const creditsScope = useChatTargetAiCreditsScope(target);
  const walletKey = useAiCreditsWalletKey(target);
  const pendingHandoff = useAiCreditsHandoffStore((s) =>
    selectAiCreditsHandoff(s, walletKey),
  );
  const currentHandoff: {
    readonly id: string | null;
    readonly feedback: AiCreditsCheckFeedbackKind | null;
  } | null =
    walletKey !== null
      ? pendingHandoff
      : handoff === null
        ? null
        : { id: null, feedback: handoff.state.feedback };
  const chatKey = target ? chatBannerKey(target) : null;
  const chatKeyRef = useRef(chatKey);
  chatKeyRef.current = chatKey;
  const reportHandoff = useCallback(
    (state: GetAiCreditsHandoffState | null): void => {
      setHandoff(
        state === null ? null : { state, chatKey: chatKeyRef.current },
      );
    },
    [],
  );

  const billable = provider === 'claude' || provider === 'codex';
  const derived =
    !availability.loading &&
    !availability.nativeAuth &&
    !availability.creditsEligible;
  const runtimeSignalActive =
    runtimeSignal !== null && effectiveBillingFramework !== 'subscription';
  const dispatchDeadEnd = noDispatchableModel !== null;
  const policyRestricted = noDispatchableModel?.policyRestricted === true;
  const creditsOnlyDeadEnd =
    policyRestricted &&
    noDispatchableModel?.lanesNeeded?.length === 1 &&
    noDispatchableModel.lanesNeeded[0] === 'ai-credits';
  const policyOnlyDeadEnd =
    policyRestricted &&
    ((noDispatchableModel?.missing === 'policy-allowance' &&
      (noDispatchableModel.lanesNeeded?.length ?? 0) === 0) ||
      (noDispatchableModel?.missing === 'both' &&
        noDispatchableModel.hasPolicyAllowedLane === false));
  const visible =
    billable &&
    (derived || runtimeSignalActive || dispatchDeadEnd || signedOutNoSource);

  const [readVisible, setReadVisible] = useState(visible);
  if (visible !== readVisible) {
    setReadVisible(visible);
    if (visible) {
      setCoverageSettled(false);
    }
  }

  const [refreshCoverage, setRefreshCoverage] = useState(0);

  useEffect(() => {
    setNativeAvailability(null);
    setCoverageSettled(false);
  }, [creditsScope]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const native =
          await window.api.loadNativeAiCreditsAvailability(creditsScope);
        if (!cancelled) {
          setNativeAvailability(native);
        }
      } catch {
        if (!cancelled) {
          setNativeAvailability(null);
        }
      } finally {
        if (!cancelled) {
          setCoverageSettled(true);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [visible, refreshCoverage, creditsScope]);

  const providerLabel = getModelCatalogProviderLabel(provider);
  const coverage = resolveAiCreditsCoverage(nativeAvailability);
  const { showPurchase } = coverage;
  const showContactAdmin = coverage.showContactAdmin || policyOnlyDeadEnd;

  const standardCreditsRefusal =
    providerChoiceContext === undefined &&
    !policyOnlyDeadEnd &&
    !creditsOnlyDeadEnd &&
    !policyRestricted &&
    (dispatchDeadEnd || runtimeSignalActive || queuedCreditHeld);
  const showSignIn =
    standardCreditsRefusal ||
    (!gatewayOnlyModel &&
      !availability.nativeAuth &&
      noDispatchableModel?.missing !== 'policy-allowance' &&
      (noDispatchableModel?.lanesNeeded === undefined ||
        noDispatchableModel.lanesNeeded.some(
          (lane) => lane === 'claude-native' || lane === 'codex-native',
        )));

  const showFallbackCredits =
    coverageSettled &&
    !coverage.canSpendCredits &&
    !showSignIn &&
    !showPurchase &&
    !showContactAdmin;
  const creditsCanHelp = !policyOnlyDeadEnd;
  const coverageRecovered = coverageSettled && coverage.canSpendCredits;
  const standDown =
    coverageRecovered &&
    !dispatchDeadEnd &&
    !signedOutNoSource &&
    pendingHandoff === null;
  const pendingCredits = !coverageSettled && !showSignIn;
  const showCreditsButton =
    creditsCanHelp &&
    (standardCreditsRefusal ||
      showPurchase ||
      showFallbackCredits ||
      pendingCredits ||
      pendingHandoff !== null);

  useEffect(() => {
    if (walletKey === null) setHandoff(null);
  }, [walletKey, creditsScope, visible, showCreditsButton]);
  const creditsDisabled = !coverageSettled;
  const hasActions = showSignIn || showCreditsButton;

  const arrival = useAiCreditsArrivalStore((s) =>
    selectAiCreditsArrivalForChat(s, target, ARRIVAL_ORIGINS),
  );
  const arrivalEvidence = useAiCreditsArrivalStore((s) =>
    selectAiCreditsArrivalEvidence(s, arrival?.handoffId),
  );
  const arrivalHandoffId = arrival?.handoffId ?? null;
  useEffect(() => {
    if (arrivalHandoffId === null || onCreditsArrived === undefined) return;
    if (reportedSignedOutArrivals.has(arrivalHandoffId)) return;
    if (onCreditsArrived()) reportedSignedOutArrivals.add(arrivalHandoffId);
  }, [arrivalHandoffId, onCreditsArrived]);
  useEffect(() => {
    if (aiCreditsCardVisible && arrivalHandoffId !== null) {
      markAiCreditsArrivalRouted(arrivalHandoffId);
    }
  }, [aiCreditsCardVisible, arrivalHandoffId]);
  const arrivalPending = billable && arrival !== null;
  const awaitingCard = arrivalPending && aiCreditsCardExpected;
  const showArrival =
    arrivalPending && !aiCreditsCardVisible && !aiCreditsCardExpected;

  const wasTurnActive = useRef(turnActive);
  useEffect(() => {
    const started = !wasTurnActive.current && turnActive;
    wasTurnActive.current = turnActive;
    if (started && arrivalHandoffId !== null) {
      clearAiCreditsArrival(arrivalHandoffId);
    }
  }, [turnActive, arrivalHandoffId]);

  const frameworkKey = target ? chatBannerKey(target) : null;
  const previousFramework = useRef({
    key: frameworkKey,
    value: effectiveBillingFramework,
  });
  useEffect(() => {
    const switched =
      previousFramework.current.key === frameworkKey &&
      previousFramework.current.value === 'ai-credits' &&
      effectiveBillingFramework === 'subscription';
    previousFramework.current = {
      key: frameworkKey,
      value: effectiveBillingFramework,
    };
    if (switched && arrivalHandoffId !== null) {
      clearAiCreditsArrival(arrivalHandoffId);
    }
  }, [frameworkKey, effectiveBillingFramework, arrivalHandoffId]);

  const noticeRef = useRef<HTMLDivElement | null>(null);
  const restoreNoticeFocus = useRef(false);
  const attachNotice = useCallback((element: HTMLDivElement | null): void => {
    if (element === null) {
      const previous = noticeRef.current;
      restoreNoticeFocus.current =
        previous !== null &&
        previous.contains(previous.ownerDocument.activeElement);
      queueMicrotask((): void => {
        restoreNoticeFocus.current = false;
      });
    } else if (restoreNoticeFocus.current) {
      element.focus();
      restoreNoticeFocus.current = false;
    }
    noticeRef.current = element;
  }, []);

  const visibleHandoff =
    showCreditsButton && (!coverageRecovered || pendingHandoff !== null)
      ? currentHandoff
      : null;
  const handoffControls =
    visibleHandoff !== null &&
    handoff !== null &&
    handoff.state.handoffId === visibleHandoff.id &&
    handoff.chatKey === chatKey
      ? handoff.state
      : null;
  const showReopenBilling =
    visibleHandoff !== null && visibleHandoff.feedback !== 'check-failed';

  const connectAction = showSignIn ? (
    <NoticeButton
      variant={visibleHandoff !== null ? 'secondary' : 'primary'}
      onClick={(): void => {
        trackCreditsRecoveryClick({
          surface: 'chat_banner',
          action: 'provider_sign_in',
        });
        setLoginOpen(true);
      }}
      data-testid="chat-input-no-billing-source-sign-in"
    >
      {standardCreditsRefusal
        ? 'Connect Claude'
        : visibleHandoff !== null
          ? `${connectProviderLabel(providerLabel)} instead`
          : connectProviderLabel(providerLabel)}
    </NoticeButton>
  ) : undefined;
  const reopenBilling = {
    ...(handoffControls?.onReopenBilling !== undefined
      ? { onReopen: handoffControls.onReopenBilling }
      : {}),
    pending: handoffControls?.reopenPending === true,
    disabled: handoffControls?.reopenDisabled === true,
    testId: 'chat-input-no-billing-source-reopen-billing',
  };
  const policyBillingDeadEnd =
    policyRestricted &&
    noDispatchableModel?.missing === 'both' &&
    noDispatchableModel.hasPolicyAllowedLane !== false;
  const offersProviderChoice =
    providerChoiceContext !== undefined &&
    !policyOnlyDeadEnd &&
    !creditsOnlyDeadEnd &&
    !policyBillingDeadEnd;
  const failedTurnActive = runtimeSignalActive && !signedOutNoSource;
  const creditsUnavailableForDispatch =
    !policyRestricted &&
    noDispatchableModel?.missing === 'billing-lane' &&
    noDispatchableModel.lanesNeeded?.includes('ai-credits') === true;
  const interruptedFailedTurn =
    interruptedTurn &&
    failedTurnActive &&
    (!dispatchDeadEnd || creditsUnavailableForDispatch) &&
    !queuedCreditHeld;
  const choiceCondition: CreditsPromptCondition =
    queuedCreditHeld && !policyOnlyDeadEnd
      ? 'queued_held'
      : failedTurnActive || dispatchDeadEnd
        ? 'out_of_credits'
        : 'no_billing_source';
  const sourcelessContext = useMemo<DesktopProviderChoiceContext | undefined>(
    () =>
      providerChoiceContext === undefined
        ? undefined
        : { ...providerChoiceContext, current: null },
    [providerChoiceContext],
  );
  const providerChoice = useDesktopProviderChoice({
    context: offersProviderChoice ? sourcelessContext : undefined,
    condition: choiceCondition,
    credits: {
      balance: desktopCreditsBalance({
        settled: coverageSettled,
        canSpend: coverage.canSpendCredits,
        inconclusive: showFallbackCredits,
      }),
      viewer: isGuest ? 'guest' : 'signed-in',
      owner:
        showContactAdmin && !showCreditsButton
          ? CONTACT_ADMIN_OWNER
          : { kind: 'personal' },
      pending: visibleHandoff !== null,
      pendingFeedback: visibleHandoff?.feedback ?? null,
    },
  });
  const handledRecoveryRequestRef = useRef(recoveryRequest);
  useEffect(() => {
    if (recoveryRequest === handledRecoveryRequestRef.current) return;
    handledRecoveryRequestRef.current = recoveryRequest;
    if (providerChoice !== null && !policyOnlyDeadEnd) {
      providerChoice.openDialog();
      return;
    }
    const notice = noticeRef.current;
    if (notice === null) return;
    notice.scrollIntoView({ block: 'nearest' });
    notice.focus({ preventScroll: true });
  }, [recoveryRequest, providerChoice, policyOnlyDeadEnd]);
  const renderCreditsRowAction = (row: DesktopChoiceRow): JSX.Element | null =>
    row.action === 'check-again' ? (
      <CreditsRowPendingAction
        row={row}
        {...(handoffControls?.onReopenBilling !== undefined &&
        handoffControls.reopenDisabled !== true
          ? {
              onReopenBilling: (): void => {
                providerChoice?.closeDialog();
                handoffControls.onReopenBilling?.();
              },
            }
          : {})}
        reopenPending={handoffControls?.reopenPending === true}
        {...(handoffControls !== null
          ? {
              onCheckAgain: (): void => {
                providerChoice?.closeDialog();
                handoffControls.onCheckAgain();
              },
            }
          : {})}
        checking={handoffControls?.checking === true}
      />
    ) : (
      <span {...(creditsDisabled ? { title: 'Checking your account…' } : {})}>
        <GetAiCreditsCta
          label={
            row.action === 'sign-in-to-buy'
              ? AI_CREDITS_GUEST_PURCHASE_LABEL
              : AI_CREDITS_PURCHASE_LABEL
          }
          {...(creditsScope ? { aiCreditsScope: creditsScope } : {})}
          onCovered={(): void => {
            setCoverageSettled(false);
            setRefreshCoverage((n) => n + 1);
          }}
          handoffOnInconclusiveRead={showFallbackCredits}
          buttonVariant="secondary"
          buttonSize="sm"
          disabled={creditsDisabled}
          handoffLayout="compact"
          billingDestination="browser"
          onHandoffChange={(next): void => {
            reportHandoff(next);
            if (next !== null) providerChoice?.closeDialog();
          }}
          confirmArrival="no-billing-source"
          {...(target ? { persistHandoffFor: target } : {})}
          onGetCreditsClick={(): void => {
            trackCreditsRecoveryClick({
              surface: 'chat_banner',
              action:
                row.action === 'sign-in-to-buy'
                  ? 'account_sign_in'
                  : 'credits_purchase',
              provider: 'credits',
            });
            if (row.action === 'sign-in-to-buy') providerChoice?.closeDialog();
            else providerChoice?.notePurchaseStart();
          }}
          dataTestId="provider-choice-action-credits"
        />
      </span>
    );

  const creditsControl = (
    <span {...(creditsDisabled ? { title: 'Checking your account…' } : {})}>
      <GetAiCreditsCta
        label={
          isGuest ? AI_CREDITS_GUEST_PURCHASE_LABEL : AI_CREDITS_PURCHASE_LABEL
        }
        {...(creditsScope ? { aiCreditsScope: creditsScope } : {})}
        onCovered={(): void => {
          setCoverageSettled(false);
          setRefreshCoverage((n) => n + 1);
        }}
        handoffOnInconclusiveRead={showFallbackCredits}
        buttonVariant={
          showSignIn && visibleHandoff === null ? 'secondary' : 'primary'
        }
        buttonSize="sm"
        disabled={creditsDisabled}
        handoffLayout="compact"
        billingDestination="browser"
        onHandoffChange={reportHandoff}
        confirmArrival="no-billing-source"
        {...(target ? { persistHandoffFor: target } : {})}
        onGetCreditsClick={(): void =>
          trackCreditsRecoveryClick({
            surface: 'chat_banner',
            action: 'credits_purchase',
          })
        }
        dataTestId="chat-input-no-billing-source-get-credits"
      />
    </span>
  );

  const showDeadEnd = visible && !standDown && !awaitingCard;
  const composerSlot = useComposerNoticeRankedSlot(
    billable && (showArrival || showDeadEnd),
    { label: 'chat-input-no-billing-source-banner' },
  );
  const slotShown = composerSlot === 'shown';

  if (!billable || (!visible && !loginOpen && !showArrival)) {
    return pendingHandoff !== null ? (
      <span hidden>
        {hasActions ? (
          <>
            {connectAction}
            {showReopenBilling && (
              <NoticeButton
                variant="secondary"
                onClick={(): void => handoffControls?.onReopenBilling?.()}
                busy={reopenBilling.pending}
                disabled={
                  reopenBilling.onReopen === undefined || reopenBilling.disabled
                }
                onMouseDown={(e): void => e.preventDefault()}
                data-testid={reopenBilling.testId}
              >
                {AI_CREDITS_REOPEN_BILLING_LABEL}
              </NoticeButton>
            )}
            {showCreditsButton && creditsControl}
          </>
        ) : undefined}
      </span>
    ) : null;
  }

  const copy: CreditsRecoveryCopy = policyOnlyDeadEnd
    ? POLICY_ONLY_DEAD_END_COPY
    : creditsOnlyDeadEnd
      ? CREDITS_ONLY_DEAD_END_COPY
      : policyRestricted &&
          noDispatchableModel?.missing === 'both' &&
          noDispatchableModel.hasPolicyAllowedLane !== false
        ? POLICY_BILLING_DEAD_END_COPY
        : interruptedFailedTurn
          ? INTERRUPTED_TURN_COPY
          : hasSendableDraft &&
              (signedOutSendRefused || (failedTurnActive && !dispatchDeadEnd))
            ? FAILED_TURN_COPY
            : NO_PROVIDER_COPY;
  const providerChoiceNotice =
    providerChoice?.notice('chat-input-no-billing-source-provider-choice') ??
    null;
  const choicePrimary = providerChoiceNotice?.primary;
  const continueLabel =
    choicePrimary?.kind === 'continue-with'
      ? continueWithLabel(
          choicePrimary.source,
          providerChoiceNotice?.providerName ?? '',
        )
      : undefined;
  const message =
    signedOutSendRefused && copy === FAILED_TURN_COPY
      ? signedOutTurnMessage(providerLabel, continueLabel)
      : continueLabel !== undefined &&
          (copy === NO_PROVIDER_COPY ||
            copy === FAILED_TURN_COPY ||
            copy === INTERRUPTED_TURN_COPY)
        ? readyProviderMessage(continueLabel, {
            failedTurn: copy === FAILED_TURN_COPY,
            interrupted: copy === INTERRUPTED_TURN_COPY,
          })
        : copy.message;

  const approvedRefusal =
    providerChoice === null &&
    (standardCreditsRefusal ||
      (coverage.showContactAdmin && !policyOnlyDeadEnd)) &&
    visibleHandoff === null;
  const queuedHeld = queuedCreditHeld && !policyOnlyDeadEnd;
  const condition = choiceCondition;

  const recoveryTrigger: CreditsRecoveryTrigger = dispatchDeadEnd
    ? 'no_dispatchable_model'
    : failedTurnActive
      ? 'failed_turn'
      : 'preflight';

  return (
    <ComposerNoticeClaimed>
      {slotShown &&
        visible &&
        !policyOnlyDeadEnd &&
        !standDown &&
        !showArrival &&
        !awaitingCard && (
          <CreditsRecoveryView
            surface="chat_banner"
            trigger={recoveryTrigger}
            dedupeKey={target ? chatBannerKey(target) : 'composer'}
          />
        )}
      {!slotShown ? null : showArrival ? (
        <CreditsNotice
          condition={condition}
          owner={BUYER_OWNER}
          placement="composer"
          purchase={ARRIVAL_PURCHASE}
          arrived={{
            addedCredits: arrivalEvidence?.addedCredits ?? null,
            balanceCredits: arrivalEvidence?.balanceCredits ?? null,
          }}
          ref={attachNotice}
          data-testid="chat-input-no-billing-source-arrival"
          tabIndex={-1}
          onDismiss={(): void => {
            if (arrivalHandoffId !== null) {
              clearAiCreditsArrival(arrivalHandoffId);
            }
          }}
          dismissTestId="chat-input-no-billing-source-arrival-dismiss"
        >
          {interruptedFailedTurn
            ? INTERRUPTED_TURN_CONTINUE_COPY
            : hasSendableDraft
              ? 'Send your message now.'
              : queuedHeldUntilRetry
                ? QUEUED_MESSAGE_CREDITS_ARRIVED_COPY
                : undefined}
        </CreditsNotice>
      ) : showDeadEnd ? (
        <CreditsNotice
          condition={condition}
          heldUntilRetry={queuedHeldUntilRetry}
          owner={
            !approvedRefusal && showContactAdmin && !showCreditsButton
              ? CONTACT_ADMIN_OWNER
              : BUYER_OWNER
          }
          placement="composer"
          outOfCredits={approvedRefusal}
          interruptedTurn={interruptedFailedTurn}
          canConnectClaude={showSignIn}
          orgPoolUnavailable={coverage.showContactAdmin}
          purchase={{
            kind: 'host',
            mode: 'handoff',
            control:
              approvedRefusal && coverage.showContactAdmin ? (
                <NoticeButton
                  variant={showSignIn ? 'secondary' : 'primary'}
                  onClick={(): void => {
                    openSettingsPathOrWeb(
                      buildBillingTopUpIntentPath('/account/billing', {
                        reason: 'credits',
                        source: 'banner',
                      }),
                    );
                  }}
                >
                  {AI_CREDITS_PURCHASE_LABEL}
                </NoticeButton>
              ) : (
                creditsControl
              ),
          }}
          purchaseNeeded={showCreditsButton || approvedRefusal}
          contactAdmin={showContactAdmin}
          pending={
            visibleHandoff === null
              ? null
              : { feedback: visibleHandoff.feedback, reopenBilling }
          }
          {...(providerChoice === null
            ? {
                secondaryAction: connectAction,
                secondaryActionLeads: visibleHandoff === null,
              }
            : {})}
          {...(providerChoiceNotice !== null
            ? {
                providerChoice: providerChoiceNotice,
                completion: creditsControl,
              }
            : {})}
          {...(queuedHeld
            ? { title: MESSAGE_QUEUED_TITLE }
            : visibleHandoff === null
              ? { title: copy.title }
              : {})}
          ref={attachNotice}
          data-testid="chat-input-no-billing-source-banner"
          contactAdminTestId="chat-input-no-billing-source-contact-admin"
        >
          {queuedHeld || visibleHandoff !== null ? undefined : message}
        </CreditsNotice>
      ) : null}
      {loginOpen && (
        <AuthLoginModal
          provider={standardCreditsRefusal ? 'claude' : provider}
          onClose={(): void => setLoginOpen(false)}
        />
      )}
      <DesktopProviderChoiceDialog
        choice={providerChoice}
        renderCreditsAction={renderCreditsRowAction}
      />
    </ComposerNoticeClaimed>
  );
}
