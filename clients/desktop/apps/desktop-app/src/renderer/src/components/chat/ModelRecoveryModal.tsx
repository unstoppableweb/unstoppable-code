import { Button } from '@canopy/ui-shared/primitives/Button';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type {
  AiCreditsScopeRequest,
  CanopyCloudAccountPublicState,
  ChatModel,
  NativeAiCreditsAvailability,
  AgentProviderAuthStatus,
} from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  getExecutionHarnessForModel,
  getModelDisplayName,
  hasHydratedModelRegistry,
  isModelHarness,
} from '@canopy/desktop-shared/types';
import { isGatewayRoutableModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  AI_CREDITS_PURCHASE_LABEL,
  connectProviderLabel,
  LoadingSpinner,
} from '@canopy/ui-shared';
import {
  UnlockDialog,
  UnlockDialogFrame,
  useCreditsPurchase,
  type UnlockDialogProgress,
} from '@canopy/ui-app/credits';
import type {
  CreditsPromptOwner,
  CreditsPurchaseMode,
} from '@canopy/app-state/billing/credits';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { mayChangeCanopyCloudIdentity } from '@/lib/canopyCloudAccountChange';
import { brandText } from '@/lib/brand';
import {
  CONTACT_ORG_ADMIN_COPY,
  readSharedAiCreditsAvailability,
  resolveAiCreditsCoverage,
  useUnlockModelsAction,
  type UnlockModelsResult,
} from '@/lib/openBillingPage';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import { refreshWorkModelLibraryAccess } from '@/lib/modelLibraryAccess';
import {
  checkModelUnlockNow,
  retryModelUnlockApply,
  useModelUnlockIntentStore,
  type ModelUnlockPhase,
} from '@/lib/modelUnlockIntent';
import { modelUnlockIntentLabel } from '@/lib/modelUnlockLabel';
import { getProviderLabel } from '@/lib/providerLabels';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { guestModelGateTitle, guestModelGateToast } from '@/lib/guest-cta-copy';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import type { ModelRecovery } from '@/lib/modelPickerRowGate';
import type { GuestModelFallback } from '@/lib/guestModelFallback';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { GetAiCreditsCta } from './GetAiCreditsCta';
import { CreditsRecoveryView } from './CreditsRecoveryView';
import {
  trackCreditsRecoveryClick,
  type CreditsRecoveryAction,
} from '@/lib/creditsRecoveryTelemetry';

export interface PendingModelRecovery {
  readonly model: ChatModel;
  readonly recovery: ModelRecovery;
  readonly intent?: 'select-model' | 'enable-ai-credits';
  readonly guestFallback?: GuestModelFallback;
}

export type ModelCommitOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type GuestFallbackOutcome =
  | { readonly kind: 'committed' }
  | { readonly kind: 'redirected' }
  | { readonly kind: 'blocked'; readonly reason: string };

type GuardedCommitOutcome =
  | { readonly kind: 'committed' }
  | { readonly kind: 'redirected' }
  | { readonly kind: 'blocked'; readonly reason: string };

const OUT_OF_CREDITS_COPY = "You're out of credits.";
const OUT_OF_CREDITS_BILLING_MODE_COPY =
  "You're out of credits, so this chat stays on your subscription for now.";
const BILLING_MODE_TITLE = 'Bill this chat to AI Credits';

const GUEST_UNLOCK_PURCHASE_MODE: CreditsPurchaseMode = 'handoff';

const COMMIT_FAILED_REASON =
  'We couldn’t switch models just now. Check your connection and try again.';

export interface ModelRecoveryModalProps {
  readonly pending: PendingModelRecovery;
  readonly ownerDocument?: Document;
  readonly onCommit: (
    model: ChatModel,
  ) => ModelCommitOutcome | void | Promise<ModelCommitOutcome | void>;
  readonly onStartNewChat?: (model: ChatModel) => void;
  readonly onCancel: () => void;
  readonly aiCreditsScope?: AiCreditsScopeRequest;
  readonly onUnlockPurchase?: (
    onResumed?: (result: UnlockModelsResult) => void,
  ) => Promise<UnlockModelsResult>;
  readonly onUseGuestFallback?: (
    fallback: GuestModelFallback,
  ) => Promise<GuestFallbackOutcome>;
}

type UnlockAttempt =
  | { readonly status: 'idle' }
  | { readonly status: 'opening'; readonly requestId?: string }
  | { readonly status: 'opened'; readonly requestId?: string }
  | {
      readonly status: 'adopted';
      readonly requestId: string;
      readonly newPurchaseFailed?: true;
    }
  | { readonly status: 'contact-admin' }
  | { readonly status: 'failed' };

function isPendingUnlockPhase(
  phase: ModelUnlockPhase | null,
): phase is 'waiting' | 'timed-out' {
  return phase === 'waiting' || phase === 'timed-out';
}

function readPendingUnlockRequestId(): string | null {
  const { intent, phase } = useModelUnlockIntentStore.getState();
  return intent !== null && isPendingUnlockPhase(phase)
    ? intent.requestId
    : null;
}

function trackedUnlockRequestId(
  attempt: UnlockAttempt,
  pendingRequestId: string | null,
): string | undefined {
  if (pendingRequestId !== null) return pendingRequestId;
  return attempt.status === 'opened' ||
    attempt.status === 'adopted' ||
    attempt.status === 'opening'
    ? attempt.requestId
    : undefined;
}

type AccountRead =
  | { readonly status: 'loading' }
  | { readonly status: 'inconclusive' }
  | {
      readonly status: 'settled';
      readonly availability: NativeAiCreditsAvailability;
      readonly guest: boolean;
      readonly libraryPurchaseRequired: boolean;
    };

export function ModelRecoveryModal(
  props: ModelRecoveryModalProps,
): JSX.Element {
  const [accountEpoch, setAccountEpoch] = useState(0);
  const key = JSON.stringify([
    props.pending,
    props.aiCreditsScope,
    accountEpoch,
  ]);
  const lifetimeRef = useRef({ key, valid: true });
  if (lifetimeRef.current.key !== key) {
    lifetimeRef.current.valid = false;
    lifetimeRef.current = { key, valid: true };
  }
  const lifetime = lifetimeRef.current;
  const isCurrentAttempt = useCallback(
    (): boolean => lifetime.valid,
    [lifetime],
  );
  useEffect(() => {
    lifetimeRef.current.valid = true;
    const invalidate = (event: Event): void => {
      if (!mayChangeCanopyCloudIdentity(event)) return;
      if (useCloudConnectGateStore.getState().pending !== null) return;
      lifetimeRef.current.valid = false;
      setAccountEpoch((epoch) => epoch + 1);
    };
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, invalidate);
    return (): void => {
      lifetimeRef.current.valid = false;
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        invalidate,
      );
    };
  }, []);
  return (
    <ModelRecoveryAttempt
      key={key}
      {...props}
      isCurrentAttempt={isCurrentAttempt}
    />
  );
}

function ModelRecoveryAttempt({
  pending,
  ownerDocument,
  onCommit,
  onStartNewChat,
  onCancel,
  aiCreditsScope,
  onUnlockPurchase,
  onUseGuestFallback,
  isCurrentAttempt,
}: ModelRecoveryModalProps & {
  readonly isCurrentAttempt: () => boolean;
}): JSX.Element | null {
  const modelLabel = getModelDisplayName(pending.model);
  const guestSignInRef = useRef<HTMLButtonElement | null>(null);
  const gatewayRoutesKnown = hasHydratedModelRegistry();
  const needsGatewayRoute = pending.recovery.kind === 'needs-billing-source';
  const creditsCanRunPendingModel =
    !needsGatewayRoute ||
    !gatewayRoutesKnown ||
    isGatewayRoutableModel(pending.model);
  const creditsProvenToRunPendingModel =
    !needsGatewayRoute ||
    (gatewayRoutesKnown && isGatewayRoutableModel(pending.model));
  const [read, setRead] = useState<AccountRead>({ status: 'loading' });
  const unlockPurchaseMode: CreditsPurchaseMode =
    useCreditsPurchase(null).mode ?? 'unavailable';
  const [loginOpen, setLoginOpen] = useState(false);
  const [signInBusy, setSignInBusy] = useState(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const mountedRef = useRef(true);
  const providerAuthSnapshotRef = useRef<{
    readonly provider: 'claude' | 'codex';
    readonly authenticated: false;
  } | null>(null);
  const cloudGatePending = useCloudConnectGateStore((s) => s.pending);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onUseGuestFallbackRef = useRef(onUseGuestFallback);
  onUseGuestFallbackRef.current = onUseGuestFallback;
  const readSeqRef = useRef(0);
  const committedRef = useRef(false);
  const [commitBlockedReason, setCommitBlockedReason] = useState<string | null>(
    null,
  );
  const [commitAttempt, setCommitAttempt] = useState(0);
  const [commitRetryBusy, setCommitRetryBusy] = useState(false);
  const creditsRecoveryShownRef = useRef(false);
  const trackRecoveryClick = useCallback(
    (action: CreditsRecoveryAction): void => {
      if (!creditsRecoveryShownRef.current) return;
      trackCreditsRecoveryClick({ surface: 'model_recovery', action });
    },
    [],
  );
  const commitInFlightRef = useRef(false);
  const runGuardedCommit = useCallback(
    async (
      attempt: () => Promise<GuardedCommitOutcome>,
      onBlocked: (reason: string) => void,
    ): Promise<boolean> => {
      if (!mountedRef.current || !isCurrentAttempt()) return false;
      if (committedRef.current) return true;
      if (commitInFlightRef.current) return false;
      commitInFlightRef.current = true;
      try {
        const outcome = await attempt();
        if (outcome.kind === 'blocked') {
          if (mountedRef.current && isCurrentAttempt())
            onBlocked(outcome.reason);
          return false;
        }
        if (outcome.kind === 'redirected') return false;
        committedRef.current = true;
        return true;
      } catch (error) {
        reportClientAppError(error);
        if (mountedRef.current && isCurrentAttempt())
          onBlocked(COMMIT_FAILED_REASON);
        return false;
      } finally {
        commitInFlightRef.current = false;
      }
    },
    [isCurrentAttempt],
  );
  const commitModel = useCallback(
    async (model: ChatModel): Promise<boolean> => {
      const committed = await runGuardedCommit(async () => {
        const outcome = await onCommitRef.current(model);
        return outcome !== undefined && outcome.ok === false
          ? { kind: 'blocked', reason: outcome.reason }
          : { kind: 'committed' };
      }, setCommitBlockedReason);
      if (committed && mountedRef.current) setCommitBlockedReason(null);
      return committed;
    },
    [runGuardedCommit],
  );
  const [fallbackBusy, setFallbackBusy] = useState(false);
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const handleUseGuestFallback = useCallback(
    (fallback: GuestModelFallback): void => {
      const selectFallback = onUseGuestFallbackRef.current;
      if (!selectFallback || commitInFlightRef.current || committedRef.current)
        return;
      setFallbackBusy(true);
      setFallbackError(null);
      void runGuardedCommit(
        () => selectFallback(fallback),
        setFallbackError,
      ).finally(() => {
        if (mountedRef.current) setFallbackBusy(false);
      });
    },
    [runGuardedCommit],
  );

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const refreshAccountRead = useCallback(
    async (
      options: { readonly fresh?: boolean } = {},
    ): Promise<AccountRead | undefined> => {
      const seq = ++readSeqRef.current;
      let availability: NativeAiCreditsAvailability | null = null;
      let account: CanopyCloudAccountPublicState | null | undefined;
      availability = await readSharedAiCreditsAvailability({
        ...options,
        ...(aiCreditsScope ? { scope: aiCreditsScope } : {}),
      });
      try {
        account = await window.api.loadCanopyCloudAccount();
      } catch (error) {
        reportClientAppError(error);
        account = null;
      }
      const libraryRead =
        pending.recovery.kind === 'needs-purchase' ||
        pending.recovery.kind === 'needs-account'
          ? await refreshWorkModelLibraryAccess(aiCreditsScope)
          : undefined;
      if (
        !mountedRef.current ||
        !isCurrentAttempt() ||
        seq !== readSeqRef.current
      )
        return;
      if (!availability || availability.inconclusive === true) {
        setRead({ status: 'inconclusive' });
        return;
      }
      const guest =
        !isCanopyCloudConnected(account) ||
        isGuestAccount(account ?? undefined);
      const libraryPurchaseRequired =
        !guest &&
        (pending.recovery.kind === 'needs-purchase'
          ? libraryRead === null || libraryRead?.access === 'needs_purchase'
          : pending.recovery.kind === 'needs-account' &&
            libraryRead?.access === 'needs_purchase');
      const nextRead: AccountRead = {
        status: 'settled',
        availability,
        guest,
        libraryPurchaseRequired,
      };
      const coverage = resolveAiCreditsCoverage(nextRead.availability);
      const guestAccountGateStands =
        pending.recovery.kind === 'needs-account' && nextRead.guest;
      if (
        !guestAccountGateStands &&
        !libraryPurchaseRequired &&
        coverage.canSpendCredits &&
        creditsProvenToRunPendingModel
      ) {
        announceAiCreditsChanged();
        if (await commitModel(pending.model)) return;
      }
      if (
        !mountedRef.current ||
        !isCurrentAttempt() ||
        seq !== readSeqRef.current
      )
        return;
      setRead(nextRead);
      return nextRead;
    },
    [
      aiCreditsScope,
      commitModel,
      creditsProvenToRunPendingModel,
      pending.model,
      pending.recovery.kind,
      isCurrentAttempt,
    ],
  );

  const [unlockAttempt, setUnlockAttempt] = useState<UnlockAttempt>(
    (): UnlockAttempt => {
      const requestId = readPendingUnlockRequestId();
      return requestId === null
        ? { status: 'idle' }
        : { status: 'adopted', requestId };
    },
  );
  const [unlockCheckBusy, setUnlockCheckBusy] = useState(false);
  const [unlockApplyBusy, setUnlockApplyBusy] = useState(false);
  const unlockOpeningRef = useRef(false);
  const defaultUnlockModels = useUnlockModelsAction(aiCreditsScope);
  const onUnlockPurchaseRef = useRef(onUnlockPurchase);
  onUnlockPurchaseRef.current = onUnlockPurchase;
  const pendingUnlockRequestId = useModelUnlockIntentStore((state) =>
    state.intent !== null && isPendingUnlockPhase(state.phase)
      ? state.intent.requestId
      : null,
  );
  const unlockRequestId = trackedUnlockRequestId(
    unlockAttempt,
    pendingUnlockRequestId,
  );
  const unlockPhase = useModelUnlockIntentStore((state) =>
    unlockRequestId !== undefined && state.intent?.requestId === unlockRequestId
      ? state.phase
      : null,
  );
  const unlockModelId = useModelUnlockIntentStore((state) =>
    unlockRequestId !== undefined && state.intent?.requestId === unlockRequestId
      ? state.intent.modelId
      : null,
  );
  const unlockModelLabel = modelUnlockIntentLabel(unlockModelId);

  const unlockStoreRequestId = useModelUnlockIntentStore(
    (state) => state.intent?.requestId ?? null,
  );
  useEffect(() => {
    if (
      unlockAttempt.status === 'opening' ||
      unlockAttempt.status === 'contact-admin'
    )
      return;
    if (pendingUnlockRequestId !== null) {
      if (
        (unlockAttempt.status !== 'opened' &&
          unlockAttempt.status !== 'adopted') ||
        unlockAttempt.requestId !== pendingUnlockRequestId
      ) {
        setUnlockAttempt({
          status: 'adopted',
          requestId: pendingUnlockRequestId,
        });
      }
      return;
    }
    if (
      unlockAttempt.status === 'adopted' &&
      unlockStoreRequestId !== unlockAttempt.requestId
    ) {
      setUnlockAttempt({ status: 'idle' });
    }
  }, [pendingUnlockRequestId, unlockAttempt, unlockStoreRequestId]);

  const openUnlockCheckout = useCallback(
    (replacing?: string): void => {
      if (unlockOpeningRef.current) return;
      const pendingRequestId = readPendingUnlockRequestId();
      if (pendingRequestId !== null) {
        const { phase } = useModelUnlockIntentStore.getState();
        if (pendingRequestId !== replacing || phase !== 'timed-out') {
          setUnlockAttempt({ status: 'adopted', requestId: pendingRequestId });
          return;
        }
      } else if (replacing !== undefined) {
        return;
      }
      unlockOpeningRef.current = true;
      setUnlockAttempt({
        status: 'opening',
        ...(replacing === undefined ? {} : { requestId: replacing }),
      });
      const settle = (result: UnlockModelsResult): void => {
        if (!mountedRef.current) return;
        const stillPending = readPendingUnlockRequestId();
        if (result.outcome === 'failed' && stillPending !== null) {
          setUnlockAttempt({
            status: 'adopted',
            requestId: stillPending,
            newPurchaseFailed: true,
          });
          return;
        }
        if (
          result.outcome === 'failed' &&
          replacing !== undefined &&
          useModelUnlockIntentStore.getState().intent?.requestId === replacing
        ) {
          setUnlockAttempt({ status: 'adopted', requestId: replacing });
          return;
        }
        if (result.outcome === 'unlocked') {
          setUnlockAttempt({ status: 'idle' });
          void refreshAccountRead({ fresh: true });
          return;
        }
        if (result.outcome === 'sign-in') {
          setUnlockAttempt({ status: 'idle' });
          return;
        }
        setUnlockAttempt(
          result.outcome === 'opened'
            ? {
                status: 'opened',
                ...(result.requestId !== undefined
                  ? { requestId: result.requestId }
                  : {}),
              }
            : { status: result.outcome },
        );
      };
      void (async (): Promise<void> => {
        let result: UnlockModelsResult;
        try {
          result = await (onUnlockPurchaseRef.current
            ? onUnlockPurchaseRef.current(settle)
            : defaultUnlockModels({
                source: 'desktop',
                modelId: pending.model,
                onResumed: settle,
              }));
        } catch (error) {
          reportClientAppError(error);
          result = { outcome: 'failed' };
        }
        unlockOpeningRef.current = false;
        settle(result);
      })();
    },
    [defaultUnlockModels, pending.model, refreshAccountRead],
  );

  const handleUnlockPurchase = useCallback((): void => {
    openUnlockCheckout();
  }, [openUnlockCheckout]);

  const handleUnlockCheckNow = useCallback((): void => {
    setUnlockCheckBusy(true);
    void checkModelUnlockNow().finally((): void => {
      if (mountedRef.current) setUnlockCheckBusy(false);
    });
  }, []);

  const handleUnlockApplyRetry = useCallback((): void => {
    setUnlockApplyBusy(true);
    void retryModelUnlockApply().finally((): void => {
      if (mountedRef.current) setUnlockApplyBusy(false);
    });
  }, []);

  const handleCoveredFromCta = useCallback(async (): Promise<boolean> => {
    if (!creditsProvenToRunPendingModel) {
      void refreshAccountRead({ fresh: true });
      return false;
    }
    return commitModel(pending.model);
  }, [
    commitModel,
    creditsProvenToRunPendingModel,
    pending.model,
    refreshAccountRead,
  ]);

  useEffect(() => {
    if (pending.recovery.kind === 'needs-new-chat') {
      return;
    }
    void refreshAccountRead({ fresh: true });
  }, [pending.recovery.kind, refreshAccountRead]);

  const sawCloudGateRef = useRef(false);
  useEffect(() => {
    if (cloudGatePending !== null) {
      sawCloudGateRef.current = true;
      return;
    }
    if (!sawCloudGateRef.current) return;
    sawCloudGateRef.current = false;
    if (pending.recovery.kind === 'needs-new-chat') return;
    void refreshAccountRead();
  }, [cloudGatePending, pending.recovery.kind, refreshAccountRead]);

  const handleRetry = useCallback((): void => {
    trackRecoveryClick('retry');
    setRetryBusy(true);
    void (async (): Promise<void> => {
      await refreshAccountRead({ fresh: true });
      if (mountedRef.current) {
        setRetryBusy(false);
      }
    })();
  }, [refreshAccountRead, trackRecoveryClick]);

  const probeProviderAuth = useCallback(
    async (
      provider: 'claude' | 'codex',
    ): Promise<AgentProviderAuthStatus | null> => {
      try {
        return provider === 'claude'
          ? await window.api.getClaudeAuthStatus({ forceRefresh: true })
          : await window.api.getCodexAuthStatus({ forceRefresh: true });
      } catch (error) {
        reportClientAppError(error);
        return null;
      }
    },
    [],
  );

  const handleSignIn = useCallback((): void => {
    if (pending.recovery.kind !== 'needs-billing-source') return;
    trackRecoveryClick('provider_sign_in');
    const provider = pending.recovery.provider;
    setSignInBusy(true);
    void (async (): Promise<void> => {
      const status = await probeProviderAuth(provider);
      if (!mountedRef.current) return;
      if (status === null || status.probeFailed === true) {
        providerAuthSnapshotRef.current = null;
        setSignInBusy(false);
        setRead({ status: 'inconclusive' });
        return;
      }
      if (status.authenticated === true) {
        if (!(await commitModel(pending.model))) setSignInBusy(false);
        return;
      }
      providerAuthSnapshotRef.current = {
        provider,
        authenticated: false,
      };
      setSignInBusy(false);
      setLoginOpen(true);
    })();
  }, [
    commitModel,
    pending.model,
    pending.recovery,
    probeProviderAuth,
    trackRecoveryClick,
  ]);

  const handleLoginClosed = useCallback((): void => {
    setLoginOpen(false);
    if (pending.recovery.kind !== 'needs-billing-source') {
      return;
    }
    const provider = pending.recovery.provider;
    const snapshot = providerAuthSnapshotRef.current;
    providerAuthSnapshotRef.current = null;
    if (!snapshot || snapshot.provider !== provider) {
      setSignInBusy(false);
      setRead({ status: 'inconclusive' });
      return;
    }
    setSignInBusy(true);
    void (async (): Promise<void> => {
      const status = await probeProviderAuth(provider);
      if (!mountedRef.current) return;
      if (status === null || status.probeFailed === true) {
        setSignInBusy(false);
        setRead({ status: 'inconclusive' });
        return;
      }
      if (status.authenticated === true) {
        if (!(await commitModel(pending.model))) setSignInBusy(false);
        return;
      }
      if (mountedRef.current) {
        setSignInBusy(false);
        void refreshAccountRead();
      }
    })();
  }, [
    pending.recovery,
    pending.model,
    commitModel,
    probeProviderAuth,
    refreshAccountRead,
  ]);

  if (loginOpen && pending.recovery.kind === 'needs-billing-source') {
    return (
      <AuthLoginModal
        provider={pending.recovery.provider}
        ownerDocument={ownerDocument}
        onClose={handleLoginClosed}
      />
    );
  }

  const hiddenBehindCloudGate = cloudGatePending !== null;

  const signInProvider =
    pending.recovery.kind === 'needs-billing-source'
      ? pending.recovery.provider
      : null;

  const renderSignIn = (
    weight: 'primary' | 'secondary' = 'secondary',
    label: string = signInProvider
      ? connectProviderLabel(getProviderLabel(signInProvider))
      : '',
  ): JSX.Element | null => {
    if (!signInProvider) return null;
    return (
      <Button
        size="compact"
        variant={weight}
        className="w-full"
        data-testid="model-recovery-sign-in"
        loading={signInBusy}
        spinnerTestId="model-recovery-sign-in-spinner"
        onClick={handleSignIn}
      >
        {label}
      </Button>
    );
  };

  const renderRetry = (): JSX.Element => (
    <Button
      size="compact"
      variant="primary"
      className="w-full"
      data-testid="model-recovery-try-again"
      loading={retryBusy}
      spinnerTestId="model-recovery-try-again-spinner"
      onClick={handleRetry}
    >
      Try again
    </Button>
  );

  const handleDismiss = (): void => {
    trackRecoveryClick('dismiss');
    onCancel();
  };

  const shell = (
    title: string,
    body: JSX.Element,
    actions?: JSX.Element,
  ): JSX.Element => (
    <UnlockDialogFrame
      title={title}
      onDismiss={handleDismiss}
      hidden={hiddenBehindCloudGate}
      dataTestId="model-recovery-modal"
      {...(ownerDocument === undefined ? {} : { ownerDocument })}
      {...(actions === undefined ? {} : { actions })}
    >
      {body}
    </UnlockDialogFrame>
  );

  if (pending.recovery.kind === 'needs-new-chat') {
    const { lockedProvider, lockedHarness } = pending.recovery;
    const sourceHarness =
      lockedHarness ??
      (isModelHarness(lockedProvider) ? lockedProvider : undefined);
    const lockedLabel = sourceHarness
      ? `the ${getProviderLabel(sourceHarness)} harness`
      : getProviderLabel(lockedProvider);
    const targetHarness = getExecutionHarnessForModel(pending.model);
    const targetLabel = targetHarness
      ? `the ${getProviderLabel(targetHarness)} harness`
      : 'another harness';
    return shell(
      `Start a new chat with ${targetLabel}?`,
      <span data-testid="model-recovery-new-chat-body">
        {`This chat uses ${lockedLabel} and can't switch to ${targetLabel}. Starting a new chat leaves this one unchanged.`}
      </span>,
      <>
        <Button
          size="compact"
          variant="primary"
          className="w-full"
          data-testid="model-recovery-start-new-chat"
          onClick={(): void => onStartNewChat?.(pending.model)}
        >
          {`Start a new chat`}
        </Button>
      </>,
    );
  }

  if (read.status === 'loading') {
    return shell(
      modelLabel,
      <span
        data-testid="model-recovery-checking"
        className="flex items-center gap-2"
      >
        <LoadingSpinner dataTestId="model-recovery-checking-spinner" />
        Checking your account…
      </span>,
    );
  }

  if (commitBlockedReason !== null) {
    return shell(
      modelLabel,
      <span
        role="status"
        data-testid="model-recovery-commit-blocked"
        className="flex flex-col gap-2"
      >
        <span>{commitBlockedReason}</span>
        <span
          className="fg-secondary"
          data-testid="model-recovery-blocked-hint"
        >
          {commitAttempt === 0
            ? `${modelLabel} is still waiting. Try again, or close this and pick it from the picker later.`
            : `Still no luck. Try again, or close this and pick ${modelLabel} from the picker later.`}
        </span>
      </span>,
      <>
        <Button
          size="compact"
          variant="primary"
          className="w-full"
          data-testid="model-recovery-commit-retry"
          loading={commitRetryBusy}
          spinnerTestId="model-recovery-commit-retry-spinner"
          onClick={(): void => {
            setCommitAttempt((n) => n + 1);
            setCommitRetryBusy(true);
            void commitModel(pending.model).finally(() => {
              if (mountedRef.current) setCommitRetryBusy(false);
            });
          }}
        >
          Try again
        </Button>
      </>,
    );
  }

  if (needsGatewayRoute && !gatewayRoutesKnown) {
    return shell(
      modelLabel,
      <span
        data-testid="model-recovery-checking-routes"
        className="flex items-center gap-2"
      >
        <LoadingSpinner dataTestId="model-recovery-checking-routes-spinner" />
        Checking what this model can run on…
      </span>,
    );
  }

  if (
    pending.recovery.kind === 'needs-account' &&
    read.status === 'settled' &&
    read.guest
  ) {
    const thenPurchase =
      pending.recovery.access === 'needs_sign_in_then_purchase';
    const snapshotFallback =
      onUseGuestFallback === undefined ? undefined : pending.guestFallback;
    const fallback = snapshotFallback;
    const dismissGuestGate = (): void => {
      if (!commitInFlightRef.current) onCancel();
    };
    return (
      <UnlockDialog
        owner={{ kind: 'unknown' }}
        purchase={{ mode: GUEST_UNLOCK_PURCHASE_MODE }}
        progress={{ kind: 'offer' }}
        guest={{
          subject: {
            modelLabel,
            appName: brandText.appName,
            access: thenPurchase
              ? 'needs_sign_in_then_purchase'
              : 'needs_sign_in',
          },
          ...(fallback === undefined
            ? {}
            : {
                fallback: {
                  label: fallback.label,
                  onActivate: (): void => handleUseGuestFallback(fallback),
                },
              }),
          busy: fallbackBusy,
          error: fallbackError,
          initialFocusRef: guestSignInRef,
          renderSignIn: (label): JSX.Element => (
            <Button
              size="compact"
              variant="primary"
              className="w-full"
              ref={guestSignInRef}
              data-testid="model-recovery-account-sign-in"
              disabled={fallbackBusy}
              onClick={(): void => {
                if (commitInFlightRef.current) return;
                if (thenPurchase) {
                  handleUnlockPurchase();
                  return;
                }
                useCloudConnectGateStore.getState().requestConnect(
                  {
                    title: guestModelGateTitle(),
                    subtitle: null,
                    toastMessage: guestModelGateToast(modelLabel),
                    guestBenefits: true,
                  },
                  () => {},
                );
              }}
            >
              {label}
            </Button>
          ),
        }}
        onDismiss={dismissGuestGate}
        hidden={hiddenBehindCloudGate}
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
        restoreFocus={{ when: (): boolean => false }}
        dataTestId="model-recovery-modal"
        testIdPrefix="model-recovery"
      />
    );
  }

  if (read.status === 'settled' && read.libraryPurchaseRequired) {
    const unlockLabel =
      unlockRequestId === undefined ? modelLabel : unlockModelLabel;
    const ownerOrganization = read.availability.ownerOrganization;
    const unlockOwner: CreditsPromptOwner =
      unlockAttempt.status === 'contact-admin' || ownerOrganization
        ? {
            kind: 'organization',
            canFund: unlockAttempt.status !== 'contact-admin',
            creditPool: false,
          }
        : { kind: 'personal' };
    const timedOutRequestId =
      unlockPhase === 'timed-out' ? unlockRequestId : undefined;
    const progress: UnlockDialogProgress =
      unlockPhase === 'apply-failed'
        ? { kind: 'apply-failed', busy: unlockApplyBusy }
        : unlockPhase === 'applying' || unlockPhase === 'unlocked'
          ? { kind: 'confirmed', applying: unlockPhase === 'applying' }
          : timedOutRequestId !== undefined
            ? {
                kind: 'timed-out',
                checking: unlockCheckBusy,
                opening: unlockAttempt.status === 'opening',
                newPurchaseFailed:
                  unlockAttempt.status === 'adopted' &&
                  unlockAttempt.newPurchaseFailed === true,
              }
            : unlockPhase === 'waiting'
              ? { kind: 'waiting', checking: unlockCheckBusy }
              : unlockAttempt.status === 'opened'
                ? { kind: 'opened' }
                : { kind: 'offer' };
    return (
      <UnlockDialog
        owner={unlockOwner}
        purchase={{
          mode: unlockPurchaseMode,
          onStart: handleUnlockPurchase,
          opening: unlockAttempt.status === 'opening',
          openFailed: unlockAttempt.status === 'failed',
        }}
        progress={progress}
        {...(unlockLabel === undefined ? {} : { modelLabel: unlockLabel })}
        onCheckNow={handleUnlockCheckNow}
        onNewPurchase={(): void => {
          if (timedOutRequestId !== undefined)
            openUnlockCheckout(timedOutRequestId);
        }}
        onRetrySelection={handleUnlockApplyRetry}
        onDismiss={handleDismiss}
        hidden={hiddenBehindCloudGate}
        {...(ownerDocument === undefined ? {} : { ownerDocument })}
        dataTestId="model-recovery-modal"
        testIdPrefix="model-recovery"
      />
    );
  }

  if (read.status === 'inconclusive') {
    return shell(
      modelLabel,
      <span data-testid="model-recovery-inconclusive">
        {`We couldn't check your ${brandText.appName} account just now, so we don't know what's available for ${modelLabel}.`}
      </span>,
      <>
        {renderRetry()}
        {renderSignIn()}
      </>,
    );
  }

  const coverage = resolveAiCreditsCoverage(read.availability);
  const creditsLabel = AI_CREDITS_PURCHASE_LABEL;
  const purchaseTracking = {
    billingDestination: 'browser',
    confirmArrival: 'model-picker',
    ...(aiCreditsScope ? { aiCreditsScope } : {}),
  } as const;
  const billingModeIntent = pending.intent === 'enable-ai-credits';
  const creditsRecoveryView =
    pending.recovery.kind === 'needs-billing-source' ||
    pending.recovery.kind === 'needs-credits' ? (
      <CreditsRecoveryView
        surface="model_recovery"
        trigger={billingModeIntent ? 'billing_mode_switch' : 'model_select'}
        dedupeKey={pending.model}
        shownRef={creditsRecoveryShownRef}
      />
    ) : null;
  const trackPurchaseClick = (): void => trackRecoveryClick('credits_purchase');

  if (!creditsCanRunPendingModel && signInProvider) {
    return shell(
      modelLabel,
      <span data-testid="model-recovery-native-only">
        {`This model runs on your ${getProviderLabel(signInProvider)} subscription — ${brandText.appName} AI Credits can't pay for it. ${connectProviderLabel(getProviderLabel(signInProvider))} to use it.`}
      </span>,
      renderSignIn('primary') ?? undefined,
    );
  }

  if (read.guest) {
    return shell(
      modelLabel,
      <span data-testid="model-recovery-guest">
        {`Log in, then buy credits to use ${modelLabel}.`}
        {creditsRecoveryView}
      </span>,
      <>
        {renderSignIn('primary')}
        <GetAiCreditsCta
          label={AI_CREDITS_GUEST_PURCHASE_LABEL}
          onCovered={handleCoveredFromCta}
          onOpenedInApp={onCancel}
          onGetCreditsClick={(): void => trackRecoveryClick('account_sign_in')}
          {...(aiCreditsScope ? { aiCreditsScope } : {})}
          dataTestId="model-recovery-get-credits"
          buttonVariant={signInProvider ? 'secondary' : 'primary'}
          buttonSize="compact"
        />
      </>,
    );
  }

  if (coverage.showContactAdmin) {
    const ownerOrganizationName =
      read.status === 'settled'
        ? read.availability.ownerOrganization?.name
        : undefined;
    return shell(
      modelLabel,
      <span data-testid="model-recovery-contact-admin">
        {ownerOrganizationName ? (
          <span data-testid="model-recovery-contact-admin-org">
            {`${ownerOrganizationName}'s AI Credits balance can't cover this model right now. `}
          </span>
        ) : (
          `Your organization's AI Credits balance can't cover this model right now. `
        )}
        {CONTACT_ORG_ADMIN_COPY}
        {creditsRecoveryView}
      </span>,
      <>
        {renderRetry()}
        {renderSignIn()}
      </>,
    );
  }

  const purchaseTitle = billingModeIntent
    ? BILLING_MODE_TITLE
    : signInProvider && coverage.showPurchase
      ? `Choose how to use ${modelLabel}`
      : modelLabel;
  return shell(
    purchaseTitle,
    <span data-testid="model-recovery-purchase">
      {billingModeIntent
        ? OUT_OF_CREDITS_BILLING_MODE_COPY
        : signInProvider
          ? coverage.showPurchase
            ? OUT_OF_CREDITS_COPY
            : `To use ${modelLabel}, connect ${getProviderLabel(signInProvider)} or choose another provider.`
          : `${modelLabel} runs on credits. Choose a provider to start using it.`}
      {creditsRecoveryView}
    </span>,
    <>
      {renderSignIn('primary')}
      <GetAiCreditsCta
        label={
          coverage.showPurchase
            ? creditsLabel
            : billingModeIntent
              ? 'Bill this chat to AI Credits'
              : `Use ${modelLabel}`
        }
        onCovered={handleCoveredFromCta}
        {...(coverage.showPurchase
          ? purchaseTracking
          : { onOpenedInApp: onCancel })}
        onGetCreditsClick={trackPurchaseClick}
        {...(aiCreditsScope ? { aiCreditsScope } : {})}
        dataTestId="model-recovery-get-credits"
        buttonVariant={signInProvider ? 'secondary' : 'primary'}
        buttonSize="compact"
      />
    </>,
  );
}
