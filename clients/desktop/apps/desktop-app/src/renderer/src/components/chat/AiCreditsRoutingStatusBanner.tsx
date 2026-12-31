import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { getModelCatalogProviderLabel } from '@canopy/ui-shared';
import { CoinsIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  aiCreditsArrivalTitle,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { resolveAiCreditsFundingSource } from '@canopy/desktop-shared/lib/ai-credits-funding';
import type {
  AgentUsageOverview,
  NativeAccountProvider,
} from '@canopy/desktop-shared/types';
import { useChatTargetAiCreditsScope } from '@/lib/aiCreditsScope';
import type { AiCreditsDuration } from '@/lib/chatBillingFramework';
import { formatCredits } from '@/lib/ai-credits-format';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { useComposerWorkIsPersonal } from '@/hooks/useComposerAiCreditsBalance';
import {
  clearAiCreditsArrival,
  selectAiCreditsArrivalEvidence,
  selectRoutedAiCreditsArrivalForChat,
  useAiCreditsArrivalStore,
} from '@/lib/aiCreditsArrivalConfirmation';
import {
  classifyProviderUsageSnapshot,
  type ProviderLimitLookup,
  type SettledProviderLimit,
} from '@/lib/providerLimitSnapshot';
import { scheduleAt } from '@/lib/scheduleAt';
import { formatUsageLimitTimeLabel } from '@/lib/usage-limit-time-label';
import {
  chatBannerKey,
  useNoBillingSourceSignal,
  type NoBillingSourceSignal,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import { useObservabilityStore } from '@/stores/observabilityStore';

interface AiCreditsRoutingStatusBannerProps {
  target: ChatBannerTarget | null;
  active: boolean;
  turnActive: boolean;
  persistedRefusal?: NoBillingSourceSignal | null;
  provider?: NativeAccountProvider;
  model?: string;
  onSwitchToSubscription?: (outcome: SubscriptionSwitchOutcome) => void;
  accountChangedAt?: number;
  continueInterruptedTurn?: ContinueInterruptedTurn;
  duration?: AiCreditsDuration;
}

export interface ContinueInterruptedTurn {
  onContinue: () => void;
  busy: boolean;
  error: string | null;
}

const PROVIDER_LIMIT_LOOKUP_TIMEOUT_MS = 10_000;

export type SubscriptionSwitchOutcome = { targetKey: string } & (
  | { kind: 'limited'; provider: NativeAccountProvider; resetAt: number }
  | { kind: 'unknown'; provider: NativeAccountProvider }
  | { kind: 'available'; provider?: NativeAccountProvider }
);

function useProviderLimitLookup(
  enabled: boolean,
  targetKey: string | null,
  provider: NativeAccountProvider | undefined,
  accountChangedAt: number | undefined,
  model: string | undefined,
): ProviderLimitLookup | null {
  const [state, setState] = useState<{
    key: string;
    value: SettledProviderLimit;
  } | null>(null);
  const key = `${targetKey ?? ''}|${provider ?? ''}:${accountChangedAt ?? ''}|${model ?? ''}`;

  useEffect(() => {
    if (!enabled || !provider) return;
    let cancelled = false;
    const requestedKey = key;
    let ready = false;
    let lastSummary: AgentUsageOverview['providers'][number] | undefined;
    const applySnapshot = (snapshot: AgentUsageOverview): void => {
      const summary = snapshot.providers.find(
        (item) => item.provider === provider,
      );
      if (
        summary?.lastUpdatedAt &&
        lastSummary?.lastUpdatedAt &&
        Date.parse(summary.lastUpdatedAt) <
          Date.parse(lastSummary.lastUpdatedAt)
      )
        return;
      lastSummary = summary;
      const value = classifyProviderUsageSnapshot(
        snapshot,
        provider,
        Date.now(),
        model,
      );
      setState((previous) => {
        const known = previous?.key === requestedKey ? previous.value : null;
        return value.kind === 'unknown' &&
          (!summary || summary.error || summary.errorInfo) &&
          known?.kind === 'limited' &&
          known.resetAt > Date.now()
          ? previous
          : { key: requestedKey, value };
      });
    };
    const unsubscribe = useObservabilityStore.subscribe(({ usage }) => {
      if (!ready || !usage) return;
      const summary = usage.providers.find(
        (item) => item.provider === provider,
      );
      if (summary !== lastSummary) applySnapshot(usage);
    });
    setState((previous) =>
      previous?.key === requestedKey &&
      previous.value.kind === 'limited' &&
      previous.value.resetAt > Date.now()
        ? previous
        : null,
    );
    const timeout = setTimeout(() => {
      ready = true;
      setState((previous) =>
        previous?.key === requestedKey
          ? previous
          : { key: requestedKey, value: { kind: 'unknown' } },
      );
    }, PROVIDER_LIMIT_LOOKUP_TIMEOUT_MS);
    const refresh =
      useObservabilityStore.getState().refreshProviderUsageSnapshot;
    refresh(provider).then(
      (snapshot) => {
        if (cancelled) return;
        clearTimeout(timeout);
        ready = true;
        applySnapshot(snapshot);
      },
      () => {
        if (cancelled) return;
        clearTimeout(timeout);
        ready = true;
        setState((previous) => {
          const known = previous?.key === requestedKey ? previous.value : null;
          return known?.kind === 'limited' && known.resetAt > Date.now()
            ? previous
            : { key: requestedKey, value: { kind: 'unknown' } };
        });
      },
    );
    return (): void => {
      cancelled = true;
      clearTimeout(timeout);
      unsubscribe();
    };
  }, [enabled, key, model, provider]);

  const resetAt =
    state?.value.kind === 'limited' ? state.value.resetAt : undefined;
  useEffect(() => {
    if (resetAt === undefined) return;
    return scheduleAt(resetAt, () =>
      setState((previous) =>
        previous?.value.kind === 'limited' && previous.value.resetAt === resetAt
          ? { key: previous.key, value: { kind: 'available' } }
          : previous,
      ),
    );
  }, [resetAt]);

  if (!enabled || !provider) return null;
  return state?.key === key ? state.value : { kind: 'checking' };
}

export function AiCreditsRoutingStatusBanner(
  props: AiCreditsRoutingStatusBannerProps,
): JSX.Element | null {
  if (props.target !== null && isPairedComputerId(props.target.projectId)) {
    return null;
  }
  return <AiCreditsRoutingStatusBannerContent {...props} />;
}

function AiCreditsRoutingStatusBannerContent({
  target,
  active,
  turnActive,
  provider,
  model,
  onSwitchToSubscription,
  accountChangedAt,
  continueInterruptedTurn,
  persistedRefusal,
  duration,
}: AiCreditsRoutingStatusBannerProps): JSX.Element | null {
  const visible = target !== null && active;
  const scope = useChatTargetAiCreditsScope(target);
  const personalWallet = useComposerWorkIsPersonal(target?.projectId);
  const balance = useAiCreditsUsage(scope, {
    enabled: visible,
    personalWallet,
  });
  const liveRefusal = useNoBillingSourceSignal(
    persistedRefusal === undefined ? target : null,
  );
  const refusal =
    persistedRefusal === undefined ? liveRefusal : persistedRefusal;
  const state =
    balance.refreshing ||
    (refusal &&
      (balance.lastUpdatedAt === null ||
        balance.lastUpdatedAt <= refusal.detectedAt))
      ? null
      : balance.state;
  const canSwitch = visible && onSwitchToSubscription !== undefined;
  const targetKey = target ? chatBannerKey(target) : null;
  const lookup = useProviderLimitLookup(
    canSwitch,
    targetKey,
    provider,
    accountChangedAt,
    model,
  );
  const resetAt = lookup?.kind === 'limited' ? lookup.resetAt : null;
  const subscriptionPlanLabel = useObservabilityStore((s) => {
    if (!provider || duration?.kind !== 'until-reset') return undefined;
    const summary = s.usage.providers.find(
      (candidate) => candidate.provider === provider,
    );
    return summary?.authState === 'authenticated' && summary.subscriptionLabel
      ? summary.subscriptionLabel
      : undefined;
  });

  const routedArrival = useAiCreditsArrivalStore((s) =>
    selectRoutedAiCreditsArrivalForChat(s, target),
  );
  const arrivalEvidence = useAiCreditsArrivalStore((s) =>
    selectAiCreditsArrivalEvidence(s, routedArrival?.handoffId),
  );
  const routedHandoffId = routedArrival?.handoffId ?? null;
  const wasTurnActive = useRef(turnActive);
  useEffect(() => {
    const started = !wasTurnActive.current && turnActive;
    wasTurnActive.current = turnActive;
    if (started && routedHandoffId !== null) {
      clearAiCreditsArrival(routedHandoffId);
    }
  }, [turnActive, routedHandoffId]);

  const identity = `${target ? chatBannerKey(target) : ''}|${provider ?? ''}|${model ?? ''}|${
    accountChangedAt ?? ''
  }`;
  const [confirmingFor, setConfirmingFor] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<'accept' | 'switch' | null>(
    null,
  );
  const acceptedRef = useRef(false);
  const switchButtonRef = useRef<HTMLButtonElement>(null);
  const acceptButtonRef = useRef<HTMLButtonElement>(null);

  const needsConfirmation =
    lookup?.kind === 'limited' || lookup?.kind === 'unknown';
  const confirming =
    canSwitch && confirmingFor === identity && needsConfirmation;

  useEffect(() => {
    setConfirmingFor(null);
  }, [identity, canSwitch]);

  useEffect(() => {
    if (confirmingFor !== null && lookup?.kind === 'available') {
      setConfirmingFor(null);
      setFocusRequest('switch');
    }
  }, [confirmingFor, lookup?.kind]);

  useEffect(() => {
    if (focusRequest === null) return;
    setFocusRequest(null);
    (focusRequest === 'accept'
      ? acceptButtonRef
      : switchButtonRef
    ).current?.focus();
  }, [focusRequest]);

  if (!visible) {
    return null;
  }
  const providerLabel = provider ? getModelCatalogProviderLabel(provider) : '';

  const switchToSubscription = (outcome: SubscriptionSwitchOutcome): void => {
    if (routedHandoffId !== null) clearAiCreditsArrival(routedHandoffId);
    onSwitchToSubscription?.(outcome);
  };

  const handleSwitch = (): void => {
    if (!onSwitchToSubscription || !targetKey) return;
    if (!provider || lookup?.kind === 'available') {
      switchToSubscription({
        kind: 'available',
        targetKey,
        ...(provider ? { provider } : {}),
      });
      return;
    }
    if (!needsConfirmation) return;
    acceptedRef.current = false;
    setConfirmingFor(identity);
    setFocusRequest('accept');
  };

  const cancel = (): void => {
    setConfirmingFor(null);
    setFocusRequest('switch');
  };

  const accept = (): void => {
    if (
      !onSwitchToSubscription ||
      !targetKey ||
      !provider ||
      acceptedRef.current
    )
      return;
    if (lookup?.kind === 'limited' && lookup.resetAt > Date.now()) {
      acceptedRef.current = true;
      setConfirmingFor(null);
      switchToSubscription({
        kind: 'limited',
        targetKey,
        provider,
        resetAt: lookup.resetAt,
      });
      return;
    }
    if (lookup?.kind === 'unknown') {
      acceptedRef.current = true;
      setConfirmingFor(null);
      switchToSubscription({ kind: 'unknown', targetKey, provider });
      return;
    }
    cancel();
  };

  if (confirming && provider) {
    const confirmResetLabel = formatUsageLimitTimeLabel(resetAt ?? undefined);
    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    return (
      <Notice
        intent="attention"
        title={
          confirmResetLabel
            ? `${providerLabel} is limited until ${confirmResetLabel}`
            : `Couldn't confirm your ${providerLabel} limit`
        }
        data-testid="chat-input-ai-credits-switch-confirm"
        onKeyDown={handleKeyDown}
        actions={
          <>
            <NoticeButton
              variant="secondary"
              data-testid="chat-input-ai-credits-switch-cancel"
              onClick={cancel}
            >
              Keep using credits
            </NoticeButton>
            <NoticeButton
              ref={acceptButtonRef}
              variant="primary"
              data-testid="chat-input-ai-credits-switch-accept"
              onClick={accept}
            >
              Switch anyway
            </NoticeButton>
          </>
        }
      >
        {confirmResetLabel
          ? 'Switch anyway?'
          : 'It may still be limited. Switch anyway?'}
      </Notice>
    );
  }

  const funding = resolveAiCreditsFundingSource(state);
  const resetLabel = formatUsageLimitTimeLabel(resetAt ?? undefined);
  const checking = lookup?.kind === 'checking';
  const arrivalTitle =
    routedArrival !== null
      ? aiCreditsArrivalTitle(arrivalEvidence ?? {})
      : null;
  const switchAvailable =
    onSwitchToSubscription !== undefined &&
    routedArrival?.origin !== 'no-billing-source';
  const offerSwitch = switchAvailable && continueInterruptedTurn === undefined;
  const continueButton = continueInterruptedTurn ? (
    <NoticeButton
      variant="primary"
      data-testid="chat-input-ai-credits-continue"
      disabled={continueInterruptedTurn.busy}
      aria-busy={continueInterruptedTurn.busy}
      onClick={continueInterruptedTurn.onContinue}
    >
      Continue
    </NoticeButton>
  ) : null;
  const coveredByChip =
    arrivalTitle === null && funding.kind === 'org-pool' ? (
      <span
        data-testid="chat-input-ai-credits-covered-by"
        className="min-w-0 max-w-64 truncate pr-3 font-medium"
        title={`Your personal credits are used up, so ${funding.orgName}'s shared credit pool is covering this session.`}
      >
        Covered by {funding.orgName}
      </span>
    ) : undefined;
  const switchButton = offerSwitch ? (
    <NoticeButton
      ref={switchButtonRef}
      variant="secondary"
      data-testid="chat-input-ai-credits-switch-to-subscription"
      disabled={checking}
      busy={checking}
      busyLabel="Checking…"
      onClick={handleSwitch}
    >
      Switch to subscription
    </NoticeButton>
  ) : null;
  const staysUntilSwitch = switchAvailable && duration?.kind === 'until-switch';
  const resetNote =
    staysUntilSwitch &&
    !duration.session &&
    provider !== undefined &&
    resetLabel !== null ? (
      <span
        data-testid="chat-input-ai-credits-limit-resets"
        className="pr-1 shrink-0 whitespace-nowrap tabular-nums fg-tertiary"
      >
        {providerLabel} resets {resetLabel}
      </span>
    ) : null;
  const sessionEndLabel =
    switchAvailable && duration?.kind === 'until-reset'
      ? formatUsageLimitTimeLabel(duration.resetsAt)
      : null;
  const sessionEndPlan =
    subscriptionPlanLabel ?? (provider ? providerLabel : 'your subscription');
  const sessionEndNote =
    sessionEndLabel !== null ? (
      <span
        data-testid="chat-input-ai-credits-back-to-subscription"
        className="pr-1 shrink-0 whitespace-nowrap tabular-nums fg-tertiary"
      >
        Back to {sessionEndPlan} at {sessionEndLabel}
      </span>
    ) : null;
  const staysUntilSwitchSentence = staysUntilSwitch ? (
    <span data-testid="chat-input-ai-credits-stays-until-switch">
      This chat stays on AI Credits until you switch back.
    </span>
  ) : null;
  const trailingNote = resetNote ?? sessionEndNote;
  return (
    <Notice
      intent={arrivalTitle !== null ? 'positive' : 'neutral'}
      icon={
        arrivalTitle !== null ? undefined : (
          <CoinsIcon size={16} aria-hidden="true" />
        )
      }
      title={
        arrivalTitle !== null ? (
          <span data-testid="chat-input-ai-credits-arrival">
            {arrivalTitle}
          </span>
        ) : (
          'Using AI Credits'
        )
      }
      data-testid="chat-input-ai-credits-active"
      tabIndex={-1}
      actions={
        coveredByChip || trailingNote || switchButton || continueButton ? (
          <>
            {coveredByChip}
            {trailingNote}
            {switchButton}
            {continueButton}
          </>
        ) : undefined
      }
      detail={
        continueInterruptedTurn?.error ? (
          <div data-testid="chat-input-ai-credits-continue-error">
            {continueInterruptedTurn.error}
          </div>
        ) : undefined
      }
    >
      {arrivalTitle !== null ? (
        staysUntilSwitchSentence ? (
          <>Ready to use. {staysUntilSwitchSentence}</>
        ) : (
          'Ready to use in this chat.'
        )
      ) : funding.kind === 'org-pool' ? (
        <>
          {staysUntilSwitchSentence}
          {staysUntilSwitchSentence ? ' ' : null}
          {`${funding.orgName}'s shared credit pool is covering this session.`}
        </>
      ) : funding.kind === 'personal' ? (
        <>
          {staysUntilSwitchSentence}
          {staysUntilSwitchSentence ? ' ' : null}
          <span
            data-testid="chat-input-ai-credits-balance"
            className="tabular-nums"
          >
            {formatCredits(funding.credits)} left
          </span>
          .
        </>
      ) : funding.kind === 'empty' ? (
        <>
          {staysUntilSwitchSentence}
          {staysUntilSwitchSentence ? ' ' : null}
          <span data-testid="chat-input-ai-credits-empty">
            No AI Credits left.
          </span>
        </>
      ) : (
        (staysUntilSwitchSentence ?? 'This session is paid with AI Credits.')
      )}
    </Notice>
  );
}

export function SubscriptionAvailabilityNotice({
  provider,
  onDismiss,
}: {
  provider: NativeAccountProvider;
  onDismiss: () => void;
}): JSX.Element {
  return (
    <Notice
      intent="neutral"
      title={`Couldn't confirm your ${getModelCatalogProviderLabel(provider)} limit`}
      data-testid="chat-input-subscription-availability-notice"
      tabIndex={-1}
      onDismiss={onDismiss}
      dismissLabel="Dismiss subscription limit notice"
      dismissTestId="chat-input-subscription-availability-dismiss"
    >
      If it's still limited, your next message shows ways to continue.
    </Notice>
  );
}
