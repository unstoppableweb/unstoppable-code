import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { NativeAiCreditsAvailability } from '@canopy/desktop-shared/types';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
  useAiCreditsRoutingActive,
  useVisibleUsageLimitBanner,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import { resolveAiCreditsCoverage } from '@/lib/openBillingPage';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  AI_CREDITS_PURCHASE_LABEL,
  NoticeButton,
  resumeAtLabel,
  USAGE_LIMIT_RESUME_COPY,
  usageLimitMessage,
} from '@canopy/ui-shared/components';
import { CreditsNotice, type CreditsNoticeOwner } from '@canopy/ui-app/credits';
import { CreditsRowPendingAction } from '@canopy/ui-app/providers';
import { formatUsageLimitTimeLabel } from '@/lib/usage-limit-time-label';
import type { CreditsModelRoutability } from '@/lib/chatBillingFramework';
import {
  GetAiCreditsCta,
  type GetAiCreditsHandoffState,
} from './GetAiCreditsCta';
import { aiCreditsHandoffCopy } from './aiCreditsHandoffCopy';
import {
  useAiCreditsWalletKey,
  useChatTargetAiCreditsScope,
} from '@/lib/aiCreditsScope';
import {
  endAiCreditsHandoff,
  selectAiCreditsHandoff,
  useAiCreditsHandoffStore,
} from '@/stores/aiCreditsHandoffStore';
import {
  clearAiCreditsArrivalForChat,
  markAiCreditsArrivalRouted,
  selectAiCreditsArrivalEvidence,
  selectAiCreditsArrivalForChat,
  useAiCreditsArrivalStore,
} from '@/lib/aiCreditsArrivalConfirmation';
import {
  consumeContinueOnAiCredits,
  runClaimedContinuation,
  type CreditsContinuation,
  peekContinueOnAiCredits,
  subscribeContinueOnAiCredits,
} from '@/lib/usage-limit/continueOnAiCreditsRequest';
import { useIsGuestCredential } from '@/hooks/useIsGuestCredential';
import { trackCreditsRecoveryClick } from '@/lib/creditsRecoveryTelemetry';
import {
  DesktopProviderChoiceDialog,
  useDesktopProviderChoice,
} from './providerChoice/DesktopProviderChoice';
import {
  desktopCreditsBalance,
  type DesktopChoiceRow,
  type DesktopProviderChoiceContext,
} from './providerChoice/providerChoiceFacts';

const CONTACT_ADMIN_OWNER: CreditsNoticeOwner = {
  kind: 'organization',
  canFund: false,
  creditPool: true,
};
const BUYER_OWNER: CreditsNoticeOwner = { kind: 'personal' };

export interface UsageLimitScheduleResume {
  onSchedule: () => void;
  onCancel?: () => void;
  inFlight: boolean;
  disabled: boolean;
  error: string | null;
  status?: string | null;
  scheduledForLabel: string | null;
  pendingKind?: 'reset' | 'check' | null;
  checkAtLabel?: string | null;
}

interface AiCreditsUsageLimitBannerProps {
  target: ChatBannerTarget | null;
  onUseJustThisTime?: (owner?: number) => void | Promise<boolean>;
  onUseCreditsForThisChat?: (owner?: number) => void | Promise<boolean>;
  scheduleResume?: UsageLimitScheduleResume;
  sendToContinue?: boolean;
  billsToAiCredits?: boolean;
  aiCreditsCardVisible?: boolean;
  onContinueAfterUsingCredits?: (owner?: number) => void;
  modelRoutability: CreditsModelRoutability;
  providerChoice: DesktopProviderChoiceContext | undefined;
}

export function AiCreditsUsageLimitBanner(
  props: AiCreditsUsageLimitBannerProps,
): JSX.Element | null {
  if (props.target !== null && isPairedComputerId(props.target.projectId)) {
    return null;
  }
  return <AiCreditsUsageLimitBannerContent {...props} />;
}

function AiCreditsUsageLimitBannerContent({
  target,
  onUseJustThisTime,
  onUseCreditsForThisChat,
  scheduleResume,
  sendToContinue = false,
  billsToAiCredits,
  aiCreditsCardVisible = false,
  onContinueAfterUsingCredits,
  modelRoutability,
  providerChoice: providerChoiceContext,
}: AiCreditsUsageLimitBannerProps): JSX.Element | null {
  const banner = useVisibleUsageLimitBanner(target);
  const isGuest = useIsGuestCredential();
  const routingActive = useAiCreditsRoutingActive(target);
  const billsCredits = billsToAiCredits ?? routingActive;
  const creditsScope = useChatTargetAiCreditsScope(target);
  const dismissUsageLimit = useAiCreditsBannerStore((s) => s.dismissUsageLimit);
  const arrival = useAiCreditsArrivalStore((s) =>
    selectAiCreditsArrivalForChat(s, target, 'usage-limit'),
  );
  const arrivalEvidence = useAiCreditsArrivalStore((s) =>
    selectAiCreditsArrivalEvidence(s, arrival?.handoffId),
  );

  const [availability, setAvailability] =
    useState<NativeAiCreditsAvailability | null>(null);
  const [coverageSettled, setCoverageSettled] = useState(false);
  const [handoff, setHandoff] = useState<{
    readonly state: GetAiCreditsHandoffState;
    readonly chatKey: string | null;
  } | null>(null);
  const walletKey = useAiCreditsWalletKey(target);
  const pendingHandoff = useAiCreditsHandoffStore((s) =>
    selectAiCreditsHandoff(s, walletKey),
  );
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
  const [coverageToken, setCoverageToken] = useState(0);
  const refreshCoverage = useCallback((): void => {
    setCoverageSettled(false);
    setAvailability(null);
    setCoverageToken((token) => token + 1);
  }, []);
  useEffect(() => {
    window.addEventListener(
      CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
      refreshCoverage,
    );
    return (): void => {
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        refreshCoverage,
      );
    };
  }, [refreshCoverage]);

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

  const resumeActionFocusPending = useRef(false);
  const noteResumeActionFocus = useCallback((): void => {
    const notice = noticeRef.current;
    resumeActionFocusPending.current =
      notice !== null && notice.contains(notice.ownerDocument.activeElement);
  }, []);
  const resumeTransitionKey = `${scheduleResume?.inFlight === true}|${
    scheduleResume?.scheduledForLabel ?? ''
  }|${scheduleResume?.error ?? ''}|${scheduleResume?.status ?? ''}`;
  useEffect(() => {
    if (!resumeActionFocusPending.current) return;
    const notice = noticeRef.current;
    if (notice === null) return;
    const active = notice.ownerDocument.activeElement;
    if (active === null || active === notice.ownerDocument.body) {
      notice.focus();
    }
    if (scheduleResume?.inFlight !== true) {
      resumeActionFocusPending.current = false;
    }
  }, [resumeTransitionKey, scheduleResume?.inFlight]);

  const yieldsToLiveRouting = routingActive && billsCredits;
  const steppedAside =
    providerChoiceContext !== undefined &&
    banner !== null &&
    (providerChoiceContext.current === 'claude' ||
      providerChoiceContext.current === 'codex') &&
    providerChoiceContext.current !== banner.provider;
  const bannerVisible =
    banner !== null &&
    !yieldsToLiveRouting &&
    !aiCreditsCardVisible &&
    !steppedAside;

  useEffect(() => {
    setAvailability(null);
    setCoverageSettled(false);
  }, [creditsScope]);

  useEffect(() => {
    if (!bannerVisible) {
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const native =
          await window.api.loadNativeAiCreditsAvailability(creditsScope);
        if (cancelled) return;
        setAvailability(native);
        setCoverageSettled(true);
      } catch {
        if (!cancelled) {
          setAvailability(null);
          setCoverageSettled(true);
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [bannerVisible, coverageToken, creditsScope]);

  const resetsLabel = useMemo(
    (): string | null => formatUsageLimitTimeLabel(banner?.resetsAt),
    [banner?.resetsAt],
  );

  const {
    canSpendCredits: canSwitchAndResume,
    showContactAdmin,
    showPurchase,
  } = resolveAiCreditsCoverage(availability);
  const showPricing =
    showPurchase || (pendingHandoff !== null && !showContactAdmin);
  const handoffControls =
    showPricing &&
    pendingHandoff !== null &&
    handoff !== null &&
    handoff.state.handoffId === pendingHandoff.id &&
    handoff.chatKey === chatKey
      ? handoff.state
      : null;
  const handoffCheckAgain = handoffControls?.onCheckAgain;
  const handoffChecking = handoffControls?.checking === true;
  const creditsLandedMidHandoff =
    handoffControls !== null && coverageSettled && canSwitchAndResume;
  const checkedLandingRef = useRef(false);
  useEffect(() => {
    if (!creditsLandedMidHandoff) {
      checkedLandingRef.current = false;
      return;
    }
    if (checkedLandingRef.current || handoffChecking || !handoffCheckAgain)
      return;
    checkedLandingRef.current = handoffCheckAgain();
  }, [creditsLandedMidHandoff, handoffChecking, handoffCheckAgain]);

  const arrivalId =
    arrival !== null && coverageSettled && canSwitchAndResume
      ? arrival.handoffId
      : null;
  const creditsRoutable = modelRoutability === 'routable';
  const perChatAction = creditsRoutable
    ? (onUseJustThisTime ?? onUseCreditsForThisChat)
    : undefined;
  const perChatActionRef = useRef(perChatAction);
  perChatActionRef.current = perChatAction;
  const autoRouting =
    bannerVisible &&
    arrivalId !== null &&
    perChatAction !== undefined &&
    !billsCredits;
  const confirmOnly = arrivalId !== null && billsCredits;
  const lastRoutedId = useRef<string | null>(null);
  useEffect(() => {
    if (arrivalId === null || (!autoRouting && !confirmOnly)) return;
    if (lastRoutedId.current === arrivalId) return;
    lastRoutedId.current = arrivalId;
    markAiCreditsArrivalRouted(arrivalId);
    if (autoRouting) void perChatActionRef.current?.();
  }, [autoRouting, confirmOnly, arrivalId]);

  const continueRequested = useSyncExternalStore(
    subscribeContinueOnAiCredits,
    () => (target ? peekContinueOnAiCredits(target) : false),
    () => false,
  );
  const intentBlocked =
    showPricing || showContactAdmin || pendingHandoff !== null;
  const canConsumeIntent =
    bannerVisible &&
    coverageSettled &&
    creditsRoutable &&
    canSwitchAndResume &&
    perChatAction !== undefined &&
    !intentBlocked;
  const intentSettledUnusable =
    bannerVisible &&
    coverageSettled &&
    modelRoutability !== 'unknown' &&
    !canConsumeIntent;
  const continueAfterUsingCreditsRef = useRef(onContinueAfterUsingCredits);
  continueAfterUsingCreditsRef.current = onContinueAfterUsingCredits;
  const claimedChatRef = useRef<CreditsContinuation | null>(null);
  useEffect(
    () =>
      subscribeContinueOnAiCredits(() => {
        claimedChatRef.current = null;
      }),
    [],
  );
  const targetChatId = target?.chatId ?? null;
  const coverageScopeRef = useRef(creditsScope);
  useEffect(() => {
    const scopeChanged = coverageScopeRef.current !== creditsScope;
    coverageScopeRef.current = creditsScope;
    if (
      target &&
      continueRequested &&
      bannerVisible &&
      claimedChatRef.current === null
    ) {
      claimedChatRef.current = consumeContinueOnAiCredits(target);
    }
    const claimed = claimedChatRef.current;
    if (claimed === null) return;
    if (
      !target ||
      claimed.chatId !== targetChatId ||
      claimed.projectId !== target.projectId ||
      claimed.worktreeId !== target.worktreeId
    ) {
      claimedChatRef.current = null;
      return;
    }
    if (autoRouting || scopeChanged) return;
    if (billsCredits) {
      claimedChatRef.current = null;
      runClaimedContinuation(
        claimed,
        target,
        undefined,
        continueAfterUsingCreditsRef.current,
      );
      return;
    }
    if (!bannerVisible) {
      claimedChatRef.current = null;
      return;
    }
    if (canConsumeIntent) {
      claimedChatRef.current = null;
      runClaimedContinuation(
        claimed,
        target,
        (owner) => {
          clearAiCreditsArrivalForChat(target);
          return perChatActionRef.current?.(owner);
        },
        continueAfterUsingCreditsRef.current,
      );
      return;
    }
    if (intentSettledUnusable) claimedChatRef.current = null;
  }, [
    target,
    targetChatId,
    creditsScope,
    continueRequested,
    bannerVisible,
    autoRouting,
    billsCredits,
    canConsumeIntent,
    intentSettledUnusable,
  ]);

  const providerChoice = useDesktopProviderChoice({
    context: providerChoiceContext,
    condition: 'quota_limit',
    credits: {
      balance: desktopCreditsBalance({
        settled: coverageSettled,
        canSpend: canSwitchAndResume,
        inconclusive:
          coverageSettled && availability === null && !canSwitchAndResume,
      }),
      viewer: isGuest ? 'guest' : 'signed-in',
      owner: showContactAdmin ? CONTACT_ADMIN_OWNER : BUYER_OWNER,
      pending: showPricing && pendingHandoff !== null,
      pendingFeedback: pendingHandoff?.feedback ?? null,
    },
  });

  if (
    !target ||
    !banner ||
    !bannerVisible ||
    autoRouting ||
    providerChoice === null
  ) {
    return null;
  }

  const clearArrival = (): void => {
    clearAiCreditsArrivalForChat(target);
  };

  const dismiss = (): void => {
    clearArrival();
    if (
      walletKey !== null &&
      pendingHandoff !== null &&
      pendingHandoff.origin === 'usage-limit' &&
      pendingHandoff.originChatKey === chatBannerKey(target)
    ) {
      endAiCreditsHandoff(
        walletKey,
        pendingHandoff.id,
        pendingHandoff.accountGeneration,
      );
    }
    dismissUsageLimit(target, banner.dismissKey);
  };

  const scheduledFor = scheduleResume?.scheduledForLabel ?? null;
  const pendingKind =
    scheduledFor === null ? null : (scheduleResume?.pendingKind ?? 'reset');
  const showScheduleResume = Boolean(scheduleResume) && scheduledFor === null;
  const showCancelResume =
    pendingKind !== null && scheduleResume?.onCancel !== undefined;
  const providerName = banner?.provider === 'codex' ? 'Codex' : 'Claude';
  const scheduleFeedback =
    scheduleResume?.error ?? scheduleResume?.status ?? null;
  const visibleHandoff = showPricing ? pendingHandoff : null;
  const handoffCopy =
    visibleHandoff !== null
      ? aiCreditsHandoffCopy(visibleHandoff.feedback)
      : null;

  const purchaseControl = (
    <GetAiCreditsCta
      label={AI_CREDITS_PURCHASE_LABEL}
      {...(creditsScope ? { aiCreditsScope: creditsScope } : {})}
      onCovered={refreshCoverage}
      buttonVariant="primary"
      buttonSize="sm"
      handoffLayout="compact"
      onHandoffChange={reportHandoff}
      billingDestination="browser"
      confirmArrival="usage-limit"
      persistHandoffFor={target}
      dataTestId="chat-input-usage-limit-view-plans"
    />
  );

  const owner = showContactAdmin ? CONTACT_ADMIN_OWNER : BUYER_OWNER;

  const handoffPending =
    visibleHandoff === null
      ? null
      : {
          feedback: visibleHandoff.feedback,
          reopenBilling: {
            ...(handoffControls?.onReopenBilling !== undefined
              ? { onReopen: handoffControls.onReopenBilling }
              : {}),
            pending: handoffControls?.reopenPending === true,
            disabled: handoffControls?.reopenDisabled === true,
            testId: 'chat-input-usage-limit-reopen-billing',
          },
        };
  const arrived =
    arrivalId === null
      ? null
      : {
          addedCredits: arrivalEvidence?.addedCredits ?? null,
          balanceCredits: arrivalEvidence?.balanceCredits ?? null,
        };

  const handoffReopen =
    handoffControls?.reopenDisabled === true
      ? undefined
      : handoffControls?.onReopenBilling;
  const renderCreditsRowAction = (row: DesktopChoiceRow): JSX.Element | null =>
    row.action === 'check-again' ? (
      <CreditsRowPendingAction
        row={row}
        {...(handoffReopen !== undefined
          ? {
              onReopenBilling: (): void => {
                providerChoice.closeDialog();
                handoffReopen();
              },
            }
          : {})}
        reopenPending={handoffControls?.reopenPending === true}
        {...(handoffCheckAgain !== undefined
          ? {
              onCheckAgain: (): void => {
                providerChoice.closeDialog();
                handoffCheckAgain();
              },
            }
          : {})}
        checking={handoffChecking}
      />
    ) : (
      <GetAiCreditsCta
        label={
          row.action === 'sign-in-to-buy'
            ? AI_CREDITS_GUEST_PURCHASE_LABEL
            : AI_CREDITS_PURCHASE_LABEL
        }
        {...(creditsScope ? { aiCreditsScope: creditsScope } : {})}
        onCovered={refreshCoverage}
        buttonVariant="secondary"
        buttonSize="sm"
        handoffLayout="compact"
        onHandoffChange={(next): void => {
          reportHandoff(next);
          if (next !== null) providerChoice.closeDialog();
        }}
        billingDestination="browser"
        confirmArrival="usage-limit"
        persistHandoffFor={target}
        onGetCreditsClick={(): void => {
          trackCreditsRecoveryClick({
            surface: 'chat_banner',
            action:
              row.action === 'sign-in-to-buy'
                ? 'account_sign_in'
                : 'credits_purchase',
            provider: 'credits',
          });
          if (row.action === 'sign-in-to-buy') providerChoice.closeDialog();
          else providerChoice.notePurchaseStart();
        }}
        dataTestId="provider-choice-action-credits"
      />
    );
  const choiceMessage = handoffCopy ? (
    <span data-testid="chat-input-usage-limit-handoff">
      {handoffCopy.message}
    </span>
  ) : pendingKind === 'check' ? (
    <span data-testid="chat-input-usage-limit-scheduled">
      {USAGE_LIMIT_RESUME_COPY.checking(
        scheduleResume?.checkAtLabel ?? scheduledFor ?? '',
        providerName,
      )}
    </span>
  ) : scheduledFor ? (
    <span data-testid="chat-input-usage-limit-scheduled">
      {USAGE_LIMIT_RESUME_COPY.scheduled(scheduledFor)}
    </span>
  ) : scheduleResume && resetsLabel === null ? (
    USAGE_LIMIT_RESUME_COPY.unknownReset(providerName)
  ) : sendToContinue ? (
    USAGE_LIMIT_RESUME_COPY.noResumeGuidance(resetsLabel)
  ) : (
    usageLimitMessage(resetsLabel ?? undefined)
  );
  return (
    <>
      <CreditsNotice
        condition="quota_limit"
        owner={owner}
        placement="composer"
        purchase={{ kind: 'host', mode: 'handoff', control: purchaseControl }}
        providerChoice={providerChoice.notice(
          'chat-input-usage-limit-provider-choice',
        )}
        completion={purchaseControl}
        pending={handoffPending}
        arrived={arrived}
        provider={banner.provider === 'codex' ? 'codex' : 'claude'}
        secondaryAction={
          showCancelResume && scheduleResume?.onCancel ? (
            <NoticeButton
              variant="secondary"
              onClick={(): void => {
                noteResumeActionFocus();
                scheduleResume.onCancel?.();
              }}
              disabled={scheduleResume.inFlight}
              data-testid="chat-input-usage-limit-cancel-resume"
            >
              {USAGE_LIMIT_RESUME_COPY.cancel}
            </NoticeButton>
          ) : showScheduleResume && scheduleResume ? (
            <NoticeButton
              variant="secondary"
              onClick={(): void => {
                noteResumeActionFocus();
                scheduleResume.onSchedule();
              }}
              disabled={scheduleResume.inFlight || scheduleResume.disabled}
              data-testid="chat-input-usage-limit-schedule-resume"
            >
              {resetsLabel !== null
                ? resumeAtLabel(resetsLabel)
                : USAGE_LIMIT_RESUME_COPY.resumeWhenBack(providerName)}
            </NoticeButton>
          ) : undefined
        }
        actionsPlacement={visibleHandoff !== null ? 'below' : 'trailing'}
        ref={attachNotice}
        data-testid="chat-input-usage-limit-banner"
        tabIndex={-1}
        onDismiss={dismiss}
        {...(arrivalId === null
          ? { dismissLabel: 'Dismiss usage limit notice' }
          : {})}
        dismissTestId="chat-input-usage-limit-dismiss"
        {...(scheduleFeedback
          ? {
              detail: (
                <div data-testid="chat-input-usage-limit-resume-feedback">
                  {scheduleFeedback}
                </div>
              ),
            }
          : {})}
      >
        {choiceMessage}
      </CreditsNotice>
      <DesktopProviderChoiceDialog
        choice={providerChoice}
        renderCreditsAction={renderCreditsRowAction}
      />
    </>
  );
}
