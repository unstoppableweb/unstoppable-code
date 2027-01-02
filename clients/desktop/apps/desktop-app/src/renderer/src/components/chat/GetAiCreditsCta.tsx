import {
  Button,
  type ButtonSize,
  type ButtonVariant,
} from '@canopy/ui-shared/primitives/Button';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type {
  AiCreditsScopeRequest,
  CanopyCloudAccountPublicState,
  NativeAiCreditsAvailability,
} from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  useAiCreditsWalletKey,
  useStableAiCreditsScope,
} from '@/lib/aiCreditsScope';
import {
  AI_CREDITS_CHECK_AGAIN_LABEL,
  AI_CREDITS_HANDOFF_COPY,
  AiCreditsCheckFeedback,
  LoadingSpinner,
  type AiCreditsCheckFeedbackKind,
} from '@canopy/ui-shared';
import { resolveCreditsCoverage } from '@canopy/app-state/billing/credits';
import {
  getAiCreditsConnectContext,
  invalidateSharedAiCreditsRead,
  readSharedAiCreditsAvailability,
  type BillingDestination,
  type BillingPageOpenResult,
  type OpenBillingPageOptions,
} from '@/lib/openBillingPage';
import { announceAiCreditsChanged } from '@/lib/aiCreditsChanged';
import {
  beginAiCreditsArrivalHandoff,
  type AiCreditsArrivalHandoff,
  type AiCreditsArrivalOrigin,
} from '@/lib/aiCreditsArrivalConfirmation';
import {
  isConnectedNonGuest,
  useCloudConnectGateStore,
} from '@/stores/cloudConnectGateStore';
import {
  chatBannerKey,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import {
  aiCreditsCoverageProbe,
  aiCreditsPurchaseStore,
  selectAiCreditsHandoff,
  useAiCreditsHandoffStore,
} from '@/stores/aiCreditsHandoffStore';

function readAvailabilitySafely(
  options: {
    readonly fresh?: boolean;
    readonly scope?: AiCreditsScopeRequest | undefined;
  } = {},
): Promise<NativeAiCreditsAvailability | null> {
  return readSharedAiCreditsAvailability({
    ...(options.fresh === true ? { fresh: true } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
  });
}

function probeCreditsAvailability(
  force: boolean,
  scope: AiCreditsScopeRequest | undefined,
  key: string,
): Promise<NativeAiCreditsAvailability | null> {
  return aiCreditsCoverageProbe.probe(force, key, () =>
    readAvailabilitySafely({ fresh: true, scope }),
  );
}

const CHECK_AGAIN_MIN_BUSY_MS = 500;

export type GetAiCreditsCtaVariant = 'primary' | 'inline';

export interface GetAiCreditsHandoffState {
  readonly feedback: AiCreditsCheckFeedbackKind | null;
  readonly onReopenBilling?: () => void;
  readonly reopenPending: boolean;
  readonly reopenDisabled: boolean;
  readonly onCheckAgain: () => boolean;
  readonly checking: boolean;
  readonly handoffId: string | null;
}

export interface GetAiCreditsCtaProps {
  readonly label: string;
  readonly description?: string;
  readonly onCovered: () => boolean | void | Promise<boolean | void>;
  readonly onNeedsRecovery?: () => void;
  readonly variant?: GetAiCreditsCtaVariant;
  readonly buttonVariant?: ButtonVariant;
  readonly buttonSize?: ButtonSize;
  readonly handoffLayout?: 'block' | 'compact';
  readonly disabled?: boolean;
  readonly handoffOnInconclusiveRead?: boolean;
  readonly aiCreditsScope?: AiCreditsScopeRequest;
  readonly onOpenedInApp?: () => void;
  readonly billingDestination?: BillingDestination;
  readonly onHandoffChange?: (handoff: GetAiCreditsHandoffState | null) => void;
  readonly onGetCreditsClick?: () => void;
  readonly confirmArrival?: AiCreditsArrivalOrigin;
  readonly persistHandoffFor?: ChatBannerTarget;
  readonly dataTestId?: string;
}

interface HandoffSession {
  readonly walletKey: string;
  readonly id: string;
  readonly accountGeneration: number;
}

type CoverageCommitOutcome = 'covered' | 'uncovered' | 'unknown' | 'gone';

const HANDOFF_COPY = AI_CREDITS_HANDOFF_COPY.waiting;

function billingOpenOptions(
  destination: BillingDestination,
): OpenBillingPageOptions {
  return destination === 'browser'
    ? { destination, topUpSource: 'banner' }
    : { destination };
}

export function GetAiCreditsCta({
  label,
  description,
  onCovered,
  onNeedsRecovery,
  variant = 'primary',
  buttonVariant = variant === 'inline' ? 'secondary' : 'primary',
  buttonSize = 'compact',
  handoffLayout = 'block',
  disabled = false,
  handoffOnInconclusiveRead = false,
  aiCreditsScope,
  onOpenedInApp,
  billingDestination = 'auto',
  onHandoffChange,
  onGetCreditsClick,
  confirmArrival,
  persistHandoffFor,
  dataTestId = 'get-ai-credits-cta',
}: GetAiCreditsCtaProps): JSX.Element {
  const { scope: stableAiCreditsScope, key: aiCreditsScopeKey } =
    useStableAiCreditsScope(aiCreditsScope);
  const scopeRef = useRef(stableAiCreditsScope);
  scopeRef.current = stableAiCreditsScope;
  const scopeKeyRef = useRef(aiCreditsScopeKey);
  const requestConnect = useCloudConnectGateStore((s) => s.requestConnect);
  const cloudGatePending = useCloudConnectGateStore((s) => s.pending);
  const [busy, setBusy] = useState(false);
  const [localHandedOff, setLocalHandedOff] = useState(false);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [localCheckFeedback, setLocalCheckFeedback] =
    useState<AiCreditsCheckFeedbackKind | null>(null);
  const walletKey = useAiCreditsWalletKey(persistHandoffFor ?? null);
  const storeMode = walletKey !== null;
  const handoffRecord = useAiCreditsHandoffStore((s) =>
    selectAiCreditsHandoff(s, walletKey),
  );
  const handedOff = storeMode ? handoffRecord !== null : localHandedOff;
  const checkFeedback = storeMode
    ? (handoffRecord?.feedback ?? null)
    : localCheckFeedback;
  const walletKeyRef = useRef(walletKey);
  walletKeyRef.current = walletKey;
  const handoffRecordRef = useRef(handoffRecord);
  handoffRecordRef.current = handoffRecord;
  const originChatKeyRef = useRef<string | null>(null);
  originChatKeyRef.current = persistHandoffFor
    ? chatBannerKey(persistHandoffFor)
    : null;
  const createdHandoffRef = useRef<{
    readonly id: string;
    readonly scopeKey: string;
  } | null>(null);
  const [reopenPending, setReopenPending] = useState(false);
  const mountedRef = useRef(true);
  const lifecycleRef = useRef(0);
  const operationRef = useRef<object | null>(null);
  const minimumBusyHoldRef = useRef<{
    readonly timer: ReturnType<typeof setTimeout>;
    readonly release: () => void;
  } | null>(null);
  const checkAgainButtonRef = useRef<HTMLButtonElement | null>(null);
  const primaryButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusAfterReopenRef = useRef(false);
  const availabilityRef = useRef<NativeAiCreditsAvailability | null>(null);
  const availabilityPromiseRef =
    useRef<Promise<NativeAiCreditsAvailability | null> | null>(null);
  if (scopeKeyRef.current !== aiCreditsScopeKey) {
    scopeKeyRef.current = aiCreditsScopeKey;
    availabilityRef.current = null;
    availabilityPromiseRef.current = null;
  }
  const awaitingCloudGateRef = useRef(false);
  const sawCloudGateRef = useRef(false);
  const handoffStartedRef = useRef(false);
  const coveredRef = useRef(false);
  const coveredCommitRef = useRef<object | null>(null);
  const onCoveredRef = useRef(onCovered);
  onCoveredRef.current = onCovered;
  const onOpenedInAppRef = useRef(onOpenedInApp);
  onOpenedInAppRef.current = onOpenedInApp;
  const billingDestinationRef = useRef(billingDestination);
  billingDestinationRef.current = billingDestination;
  const onHandoffChangeRef = useRef(onHandoffChange);
  onHandoffChangeRef.current = onHandoffChange;
  const onGetCreditsClickRef = useRef(onGetCreditsClick);
  onGetCreditsClickRef.current = onGetCreditsClick;
  const confirmArrivalRef = useRef(confirmArrival);
  confirmArrivalRef.current = confirmArrival;
  const arrivalHandoffRef = useRef<AiCreditsArrivalHandoff | null>(null);
  const openingLatchRef = useRef<{
    readonly walletKey: string;
    readonly token: object;
    readonly accountGeneration: number;
  } | null>(null);
  const clearArrivalHandoff = useCallback((): void => {
    arrivalHandoffRef.current?.cancel();
    arrivalHandoffRef.current = null;
    const opening = openingLatchRef.current;
    openingLatchRef.current = null;
    if (opening !== null) {
      aiCreditsPurchaseStore.releaseOpening(opening.walletKey, opening.token);
    }
  }, []);
  const ensureArrivalHandoff = useCallback((): void => {
    const origin = confirmArrivalRef.current;
    if (origin === undefined) return;
    if (arrivalHandoffRef.current?.isLive() === true) return;
    arrivalHandoffRef.current = beginAiCreditsArrivalHandoff(
      scopeRef.current,
      origin,
      walletKeyRef.current ?? undefined,
    );
  }, []);

  const cancelMinimumBusyHold = useCallback((): void => {
    const hold = minimumBusyHoldRef.current;
    minimumBusyHoldRef.current = null;
    if (hold) {
      clearTimeout(hold.timer);
      hold.release();
    }
  }, []);

  const currentHandoffSession = useCallback((): HandoffSession | null => {
    const key = walletKeyRef.current;
    const record = handoffRecordRef.current;
    if (key === null || record === null) return null;
    return {
      walletKey: key,
      id: record.id,
      accountGeneration: record.accountGeneration,
    };
  }, []);
  const writeCheckFeedback = useCallback(
    (
      session: HandoffSession | null,
      feedback: AiCreditsCheckFeedbackKind | null,
    ): void => {
      if (session === null) {
        setLocalCheckFeedback(feedback);
        return;
      }
      aiCreditsPurchaseStore.setFeedback(
        session.walletKey,
        session.id,
        session.accountGeneration,
        feedback,
      );
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      lifecycleRef.current += 1;
      operationRef.current = null;
      cancelMinimumBusyHold();
      clearArrivalHandoff();
    };
  }, [cancelMinimumBusyHold, clearArrivalHandoff]);

  useEffect(() => {
    const seedKey = aiCreditsScopeKey;
    availabilityRef.current = null;
    lifecycleRef.current += 1;
    operationRef.current = null;
    cancelMinimumBusyHold();
    setBusy(false);
    setLocalHandedOff(false);
    setHandoffFailed(false);
    setReadFailed(false);
    setLocalCheckFeedback(null);
    setReopenPending(false);
    awaitingCloudGateRef.current = false;
    sawCloudGateRef.current = false;
    handoffStartedRef.current = false;
    coveredRef.current = false;
    coveredCommitRef.current = null;
    clearArrivalHandoff();
    const seed = readAvailabilitySafely({ scope: stableAiCreditsScope });
    availabilityPromiseRef.current = seed;
    void seed.then((native) => {
      if (
        mountedRef.current &&
        scopeKeyRef.current === seedKey &&
        availabilityPromiseRef.current === seed
      ) {
        availabilityRef.current = native;
      }
    });
  }, [
    aiCreditsScopeKey,
    stableAiCreditsScope,
    cancelMinimumBusyHold,
    clearArrivalHandoff,
  ]);

  const resolveAvailabilityForHandoff =
    useCallback(async (): Promise<NativeAiCreditsAvailability | null> => {
      const requestScopeKey = scopeKeyRef.current;
      const generation = lifecycleRef.current;
      if (availabilityRef.current !== null) {
        return availabilityRef.current;
      }
      const pending =
        availabilityPromiseRef.current ??
        readAvailabilitySafely({ scope: scopeRef.current });
      availabilityPromiseRef.current = pending;
      const native = await pending;
      if (
        !mountedRef.current ||
        lifecycleRef.current !== generation ||
        scopeKeyRef.current !== requestScopeKey
      )
        return null;
      if (native === null) {
        if (availabilityPromiseRef.current === pending) {
          availabilityPromiseRef.current = null;
        }
      }
      availabilityRef.current = native;
      return native;
    }, []);

  const commitCovered = useCallback(async (): Promise<void> => {
    if (coveredRef.current) return;
    coveredRef.current = true;
    const commit = {};
    coveredCommitRef.current = commit;
    const generation = lifecycleRef.current;
    const isCurrent = (): boolean =>
      mountedRef.current &&
      lifecycleRef.current === generation &&
      coveredCommitRef.current === commit;
    try {
      const accepted = await onCoveredRef.current();
      if (!isCurrent()) return;
      if (accepted === false) {
        coveredRef.current = false;
      }
    } catch {
      if (!isCurrent()) return;
      coveredRef.current = false;
    }
  }, []);

  const commitIfAlreadyCovered =
    useCallback(async (): Promise<CoverageCommitOutcome> => {
      const requestScopeKey = scopeKeyRef.current;
      const generation = lifecycleRef.current;
      const accountGeneration =
        walletKeyRef.current === null
          ? null
          : useAiCreditsHandoffStore.getState().accountGeneration;
      const native = await readAvailabilitySafely({
        scope: scopeRef.current,
      });
      if (
        !mountedRef.current ||
        lifecycleRef.current !== generation ||
        scopeKeyRef.current !== requestScopeKey ||
        (accountGeneration !== null &&
          useAiCreditsHandoffStore.getState().accountGeneration !==
            accountGeneration)
      ) {
        return 'gone';
      }
      if (native !== null) {
        availabilityRef.current = native;
      }
      if (native === null || native.inconclusive === true) {
        return 'unknown';
      }
      if (!resolveCreditsCoverage(native).canSpendCredits) {
        return 'uncovered';
      }
      clearArrivalHandoff();
      setBusy(false);
      announceAiCreditsChanged();
      void commitCovered();
      return 'covered';
    }, [clearArrivalHandoff, commitCovered]);

  const waitForMinimumBusy = useCallback((startedAt: number): Promise<void> => {
    const remaining = CHECK_AGAIN_MIN_BUSY_MS - (Date.now() - startedAt);
    if (remaining <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout((): void => {
        if (minimumBusyHoldRef.current?.timer === timer) {
          minimumBusyHoldRef.current = null;
        }
        resolve();
      }, remaining);
      minimumBusyHoldRef.current = { timer, release: resolve };
    });
  }, []);

  const checkCoverage = useCallback(
    async (force: boolean, quiet = false): Promise<void> => {
      if (!mountedRef.current) return;
      if (operationRef.current !== null) return;
      const storeBacked = walletKeyRef.current !== null;
      if (storeBacked) aiCreditsPurchaseStore.expire();
      const session = storeBacked ? currentHandoffSession() : null;
      if (storeBacked && session === null) return;
      if (
        session !== null &&
        force &&
        handoffRecordRef.current?.identityUnverified
      ) {
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        return;
      }
      const operation = {};
      operationRef.current = operation;
      const generation = lifecycleRef.current;
      const requestScopeKey = scopeKeyRef.current;
      const isCurrent = (): boolean =>
        mountedRef.current &&
        lifecycleRef.current === generation &&
        scopeKeyRef.current === requestScopeKey &&
        operationRef.current === operation &&
        (session === null ||
          aiCreditsPurchaseStore.isCurrent(
            session.walletKey,
            session.id,
            session.accountGeneration,
          ));
      const startedAt = Date.now();
      setBusy(true);
      if (force && !quiet) writeCheckFeedback(session, null);
      try {
        let native: NativeAiCreditsAvailability | null = null;
        try {
          native = await probeCreditsAvailability(
            force,
            scopeRef.current,
            session === null
              ? requestScopeKey
              : `handoff:${session.id}:${session.accountGeneration}`,
          );
        } catch {
          native = null;
        }
        if (!isCurrent()) return;
        if (native === null || native.inconclusive === true) {
          if (!force || quiet) return;
          await waitForMinimumBusy(startedAt);
          if (!isCurrent()) return;
          writeCheckFeedback(session, 'check-failed');
          return;
        }
        availabilityRef.current = native;
        if (resolveCreditsCoverage(native).canSpendCredits) {
          if (session !== null) {
            const completed = aiCreditsPurchaseStore.complete(
              session.walletKey,
              session.id,
              session.accountGeneration,
            );
            if (!completed) return;
            handoffStartedRef.current = false;
            announceAiCreditsChanged();
            void commitCovered();
            return;
          }
          setLocalCheckFeedback(null);
          setLocalHandedOff(false);
          handoffStartedRef.current = false;
          arrivalHandoffRef.current?.recordCovered();
          announceAiCreditsChanged();
          void commitCovered();
          return;
        }
        if (quiet || (session !== null && !force)) return;
        if (force) {
          await waitForMinimumBusy(startedAt);
          if (!isCurrent()) return;
        }
        writeCheckFeedback(session, 'uncovered');
      } finally {
        if (operationRef.current === operation) {
          operationRef.current = null;
          if (mountedRef.current && lifecycleRef.current === generation) {
            setBusy(false);
          }
        }
      }
    },
    [
      commitCovered,
      currentHandoffSession,
      waitForMinimumBusy,
      writeCheckFeedback,
    ],
  );

  const reopenBilling = useCallback((): void => {
    if (!mountedRef.current) return;
    if (operationRef.current !== null) return;
    const storeBacked = walletKeyRef.current !== null;
    const session = storeBacked ? currentHandoffSession() : null;
    if (storeBacked && session === null) return;
    const operation = {};
    operationRef.current = operation;
    const generation = lifecycleRef.current;
    const requestScopeKey = scopeKeyRef.current;
    const scope = scopeRef.current;
    const sessionCurrent = (): boolean =>
      session === null ||
      aiCreditsPurchaseStore.isCurrent(
        session.walletKey,
        session.id,
        session.accountGeneration,
      );
    const isCurrent = (): boolean =>
      mountedRef.current &&
      lifecycleRef.current === generation &&
      scopeKeyRef.current === requestScopeKey &&
      operationRef.current === operation &&
      sessionCurrent();
    setReopenPending(true);
    void (async (): Promise<void> => {
      let result: BillingPageOpenResult | 'stale';
      try {
        const native = await resolveAvailabilityForHandoff();
        result = isCurrent()
          ? await aiCreditsPurchaseStore.openHandoff({
              availability: native,
              scope,
              options: billingOpenOptions(billingDestinationRef.current),
            })
          : 'stale';
      } catch {
        result = 'failed';
      } finally {
        if (isCurrent()) setReopenPending(false);
        if (operationRef.current === operation) operationRef.current = null;
      }
      if (
        !mountedRef.current ||
        lifecycleRef.current !== generation ||
        scopeKeyRef.current !== requestScopeKey ||
        !sessionCurrent() ||
        result === 'stale'
      )
        return;
      setReopenPending(false);
      restoreFocusAfterReopenRef.current = true;
      if (session !== null) {
        if (result === 'web') writeCheckFeedback(session, null);
        if (result === 'settings') {
          restoreFocusAfterReopenRef.current = false;
          onOpenedInAppRef.current?.();
        }
        return;
      }
      setLocalCheckFeedback(null);
      if (result === 'web') {
        return;
      }
      setLocalHandedOff(false);
      handoffStartedRef.current = false;
      clearArrivalHandoff();
      if (result === 'settings') {
        restoreFocusAfterReopenRef.current = false;
        onOpenedInAppRef.current?.();
        return;
      }
      setHandoffFailed(true);
    })();
  }, [
    clearArrivalHandoff,
    currentHandoffSession,
    resolveAvailabilityForHandoff,
    writeCheckFeedback,
  ]);

  useEffect(() => {
    if (!restoreFocusAfterReopenRef.current || reopenPending) return;
    restoreFocusAfterReopenRef.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    (handedOff ? checkAgainButtonRef : primaryButtonRef).current?.focus();
  }, [handedOff, reopenPending, checkFeedback]);

  const visibleCheckFeedback = handedOff ? checkFeedback : null;
  const reopenDisabled = busy || disabled;
  const checkFeedbackState = useMemo((): {
    readonly kind: AiCreditsCheckFeedbackKind;
    readonly onReopenBilling?: () => void;
    readonly reopenPending: boolean;
    readonly reopenDisabled: boolean;
  } | null => {
    if (visibleCheckFeedback === null) return null;
    return {
      kind: visibleCheckFeedback,
      ...(visibleCheckFeedback === 'uncovered'
        ? { onReopenBilling: reopenBilling }
        : {}),
      reopenPending,
      reopenDisabled,
    };
  }, [visibleCheckFeedback, reopenBilling, reopenPending, reopenDisabled]);
  const checkAgain = useCallback((): boolean => {
    if (!mountedRef.current || operationRef.current !== null) return false;
    void checkCoverage(true, true);
    return true;
  }, [checkCoverage]);
  const handoffId = handoffRecord?.id ?? null;
  const handoffState = useMemo((): GetAiCreditsHandoffState | null => {
    if (!handedOff) return null;
    void aiCreditsScopeKey;
    return {
      feedback: visibleCheckFeedback,
      ...(visibleCheckFeedback === 'check-failed'
        ? {}
        : { onReopenBilling: reopenBilling }),
      reopenPending,
      reopenDisabled,
      onCheckAgain: checkAgain,
      checking: busy || reopenPending,
      handoffId,
    };
  }, [
    aiCreditsScopeKey,
    handoffId,
    handedOff,
    visibleCheckFeedback,
    reopenBilling,
    reopenPending,
    reopenDisabled,
    checkAgain,
    busy,
  ]);

  useEffect(() => {
    onHandoffChangeRef.current?.(handoffState);
  }, [handoffState]);

  const handoffAccountGeneration = handoffRecord?.accountGeneration;
  const handoffIdentityReady =
    handoffRecord?.accountKey !== undefined &&
    handoffRecord.identityUnverified === false;
  useEffect(() => {
    if (
      storeMode &&
      handoffId !== null &&
      handoffRecordRef.current?.identityUnverified
    ) {
      window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
    }
  }, [storeMode, handoffId, aiCreditsScopeKey]);
  useEffect(() => {
    if (!storeMode) return;
    operationRef.current = null;
    cancelMinimumBusyHold();
    setBusy(false);
    setReopenPending(false);
    coveredRef.current = false;
    coveredCommitRef.current = null;
  }, [storeMode, handoffId, handoffAccountGeneration, cancelMinimumBusyHold]);
  useEffect(() => {
    if (!storeMode || handoffId === null || !handoffIdentityReady) return;
    const created = createdHandoffRef.current;
    createdHandoffRef.current = null;
    if (created?.id === handoffId && created.scopeKey === aiCreditsScopeKey) {
      return;
    }
    void checkCoverage(true, true);
  }, [
    storeMode,
    handoffId,
    handoffAccountGeneration,
    handoffIdentityReady,
    aiCreditsScopeKey,
    checkCoverage,
  ]);

  useEffect(() => {
    if (!handedOff) {
      return;
    }
    const onReturn = (): void => {
      if (document.visibilityState === 'hidden') return;
      void checkCoverage(false);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return (): void => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [handedOff, checkCoverage]);

  const beginBillingHandoff = useCallback((): void => {
    awaitingCloudGateRef.current = false;
    if (handoffStartedRef.current) return;
    const storeWalletKey = walletKeyRef.current;
    const accountGeneration =
      useAiCreditsHandoffStore.getState().accountGeneration;
    let openingLatch: object | null = null;
    if (storeWalletKey !== null) {
      const opening = openingLatchRef.current;
      if (
        opening?.walletKey === storeWalletKey &&
        opening.accountGeneration === accountGeneration
      ) {
        openingLatch = opening.token;
      } else {
        clearArrivalHandoff();
        openingLatch = aiCreditsPurchaseStore.claimOpening(storeWalletKey);
      }
      if (openingLatch === null) {
        clearArrivalHandoff();
        setBusy(false);
        return;
      }
    }
    handoffStartedRef.current = true;
    coveredRef.current = false;
    coveredCommitRef.current = null;
    setHandoffFailed(false);
    setLocalCheckFeedback(null);
    ensureArrivalHandoff();
    void (async (): Promise<void> => {
      const requestScopeKey = scopeKeyRef.current;
      const generation = lifecycleRef.current;
      const scope = scopeRef.current;
      const releaseLatch = (): void => {
        if (storeWalletKey !== null && openingLatch !== null) {
          aiCreditsPurchaseStore.releaseOpening(storeWalletKey, openingLatch);
          if (openingLatchRef.current?.token === openingLatch) {
            openingLatchRef.current = null;
          }
        }
      };
      const isCurrent = (): boolean =>
        mountedRef.current &&
        lifecycleRef.current === generation &&
        scopeKeyRef.current === requestScopeKey &&
        (storeWalletKey === null ||
          useAiCreditsHandoffStore.getState().accountGeneration ===
            accountGeneration);
      const native = await resolveAvailabilityForHandoff();
      if (!isCurrent()) {
        releaseLatch();
        if (mountedRef.current && lifecycleRef.current === generation) {
          clearArrivalHandoff();
          handoffStartedRef.current = false;
          setBusy(false);
        }
        return;
      }
      const arrivalHandoff = arrivalHandoffRef.current;
      arrivalHandoff?.markExternalOpen();
      let result: BillingPageOpenResult;
      try {
        result = await aiCreditsPurchaseStore.openHandoff({
          availability: native,
          scope,
          options: billingOpenOptions(billingDestinationRef.current),
        });
      } catch {
        result = 'failed';
      } finally {
        releaseLatch();
      }
      if (!isCurrent()) {
        arrivalHandoff?.cancel();
        if (mountedRef.current && lifecycleRef.current === generation) {
          handoffStartedRef.current = false;
          setBusy(false);
        }
        return;
      }
      setBusy(false);
      if (result === 'web') {
        const owned = arrivalHandoffRef.current === arrivalHandoff;
        if (owned) arrivalHandoff?.retain();
        if (storeWalletKey === null) {
          setLocalHandedOff(true);
          return;
        }
        arrivalHandoffRef.current = null;
        const record = aiCreditsPurchaseStore.begin({
          walletKey: storeWalletKey,
          originChatKey: originChatKeyRef.current,
          originScopeKey: requestScopeKey,
          origin: confirmArrivalRef.current ?? null,
          accountGeneration,
          arrival: owned ? arrivalHandoff : null,
        });
        handoffStartedRef.current = false;
        if (record !== null) {
          createdHandoffRef.current = {
            id: record.id,
            scopeKey: requestScopeKey,
          };
        }
        return;
      }
      handoffStartedRef.current = false;
      clearArrivalHandoff();
      if (result === 'settings') {
        onOpenedInAppRef.current?.();
        return;
      }
      setHandoffFailed(true);
    })();
  }, [
    clearArrivalHandoff,
    ensureArrivalHandoff,
    resolveAvailabilityForHandoff,
  ]);

  const proceedAfterConnect = useCallback((): void => {
    void (async (): Promise<void> => {
      const generation = lifecycleRef.current;
      const outcome = await commitIfAlreadyCovered();
      if (!mountedRef.current || lifecycleRef.current !== generation) return;
      if (outcome === 'covered') {
        awaitingCloudGateRef.current = false;
        return;
      }
      if (outcome === 'gone') {
        awaitingCloudGateRef.current = false;
        clearArrivalHandoff();
        setBusy(false);
        return;
      }
      if (outcome === 'unknown') {
        if (handoffOnInconclusiveRead) {
          beginBillingHandoff();
          return;
        }
        awaitingCloudGateRef.current = false;
        clearArrivalHandoff();
        if (mountedRef.current) {
          setBusy(false);
          setReadFailed(true);
        }
        return;
      }
      beginBillingHandoff();
    })();
  }, [
    beginBillingHandoff,
    clearArrivalHandoff,
    commitIfAlreadyCovered,
    handoffOnInconclusiveRead,
  ]);

  const requestBillingHandoff = useCallback((): void => {
    clearArrivalHandoff();
    const storeWalletKey = walletKeyRef.current;
    if (storeWalletKey !== null) {
      const token = aiCreditsPurchaseStore.claimOpening(storeWalletKey);
      if (token === null) {
        setBusy(false);
        return;
      }
      openingLatchRef.current = {
        walletKey: storeWalletKey,
        token,
        accountGeneration:
          useAiCreditsHandoffStore.getState().accountGeneration,
      };
    }
    awaitingCloudGateRef.current = true;
    sawCloudGateRef.current = false;
    invalidateSharedAiCreditsRead();
    ensureArrivalHandoff();
    const generation = lifecycleRef.current;
    const requestScopeKey = scopeKeyRef.current;
    const connectContext = getAiCreditsConnectContext({
      destination: billingDestinationRef.current,
    });
    requestConnect(connectContext, (): void => {
      if (
        !mountedRef.current ||
        lifecycleRef.current !== generation ||
        scopeKeyRef.current !== requestScopeKey
      )
        return;
      proceedAfterConnect();
    });
  }, [
    clearArrivalHandoff,
    ensureArrivalHandoff,
    proceedAfterConnect,
    requestConnect,
  ]);

  useEffect(() => {
    if (!awaitingCloudGateRef.current) return;
    if (cloudGatePending) {
      sawCloudGateRef.current = true;
      return;
    }
    if (!sawCloudGateRef.current) return;
    const generation = lifecycleRef.current;
    void window.api
      .loadCanopyCloudAccount()
      .then((account) => {
        if (
          !mountedRef.current ||
          lifecycleRef.current !== generation ||
          !awaitingCloudGateRef.current
        )
          return;
        if (isConnectedNonGuest(account)) {
          proceedAfterConnect();
          return;
        }
        awaitingCloudGateRef.current = false;
        clearArrivalHandoff();
        setBusy(false);
      })
      .catch(() => {
        if (!mountedRef.current || lifecycleRef.current !== generation) return;
        awaitingCloudGateRef.current = false;
        clearArrivalHandoff();
        setBusy(false);
      });
  }, [clearArrivalHandoff, cloudGatePending, proceedAfterConnect]);

  const handleGetCredits = useCallback((): void => {
    onGetCreditsClickRef.current?.();
    setBusy(true);
    setHandoffFailed(false);
    setReadFailed(false);
    if (!onNeedsRecovery) {
      requestBillingHandoff();
      return;
    }

    void (async (): Promise<void> => {
      const requestScopeKey = scopeKeyRef.current;
      const generation = lifecycleRef.current;
      let native: NativeAiCreditsAvailability | null = null;
      let account: CanopyCloudAccountPublicState | null | undefined;
      try {
        [native, account] = await Promise.all([
          readAvailabilitySafely({ fresh: true, scope: scopeRef.current }),
          window.api.loadCanopyCloudAccount(),
        ]);
      } catch {
        native = null;
        account = null;
      }
      if (
        !mountedRef.current ||
        lifecycleRef.current !== generation ||
        scopeKeyRef.current !== requestScopeKey
      ) {
        return;
      }
      availabilityRef.current = native;

      const coverage = resolveCreditsCoverage(native);
      if (coverage.canSpendCredits) {
        setBusy(false);
        announceAiCreditsChanged();
        void commitCovered();
        return;
      }
      if (
        native === null ||
        native.inconclusive === true ||
        !isConnectedNonGuest(account) ||
        coverage.showContactAdmin
      ) {
        setBusy(false);
        onNeedsRecovery();
        return;
      }
      requestBillingHandoff();
    })();
  }, [commitCovered, onNeedsRecovery, requestBillingHandoff]);

  if (handedOff) {
    const checkAgain = (
      <Button
        variant={buttonVariant}
        size={buttonSize}
        ref={checkAgainButtonRef}
        data-testid={`${dataTestId}-check-again`}
        disabled={busy || disabled || reopenPending}
        aria-busy={busy}
        onMouseDown={(e): void => e.preventDefault()}
        onClick={(): void => void checkCoverage(true)}
      >
        {busy && (
          <span
            className="pointer-events-none absolute inset-y-0 left-0.5 flex items-center"
            aria-hidden="true"
          >
            <LoadingSpinner dataTestId={`${dataTestId}-spinner`} decorative />
          </span>
        )}
        {AI_CREDITS_CHECK_AGAIN_LABEL}
      </Button>
    );

    if (handoffLayout === 'compact') {
      return (
        <span
          className="inline-flex shrink-0 items-center"
          data-testid={`${dataTestId}-handoff`}
        >
          {checkAgain}
        </span>
      );
    }

    return (
      <div
        className="flex flex-col gap-1.5"
        data-testid={`${dataTestId}-handoff`}
      >
        <p className="text-2xs leading-snug fg-secondary">
          <span className="font-medium fg-primary">{HANDOFF_COPY.title}.</span>{' '}
          {HANDOFF_COPY.message}
        </p>
        {checkAgain}
        <div
          role="status"
          aria-live="polite"
          data-testid={`${dataTestId}-check-feedback-region`}
        >
          {checkFeedbackState ? (
            <AiCreditsCheckFeedback
              kind={checkFeedbackState.kind}
              {...(checkFeedbackState.onReopenBilling
                ? { onReopenBilling: checkFeedbackState.onReopenBilling }
                : {})}
              reopenPending={checkFeedbackState.reopenPending}
              reopenDisabled={checkFeedbackState.reopenDisabled}
              dataTestId={`${dataTestId}-check-feedback`}
            />
          ) : null}
        </div>
      </div>
    );
  }

  const containerClass =
    handoffLayout === 'compact'
      ? 'inline-flex shrink-0 flex-col items-stretch gap-1.5'
      : variant === 'inline'
        ? 'flex flex-col gap-1.5 pt-1.5'
        : 'flex flex-col gap-1.5';

  return (
    <div className={containerClass}>
      {description ? (
        <p className="text-2xs leading-snug fg-secondary">{description}</p>
      ) : null}
      <Button
        variant={buttonVariant}
        size={buttonSize}
        ref={primaryButtonRef}
        data-testid={dataTestId}
        disabled={busy || disabled}
        aria-busy={busy || disabled}
        onMouseDown={(e): void => e.preventDefault()}
        onClick={handleGetCredits}
      >
        {busy && (
          <LoadingSpinner dataTestId={`${dataTestId}-spinner`} decorative />
        )}
        {label}
      </Button>
      {handoffFailed ? (
        <p
          role="status"
          data-testid={`${dataTestId}-handoff-failed`}
          className="text-2xs leading-snug fg-warning"
        >
          We couldn&apos;t open your billing page. Check your connection and try
          again.
        </p>
      ) : null}
      {readFailed ? (
        <p
          role="status"
          data-testid={`${dataTestId}-read-failed`}
          className="text-2xs leading-snug fg-warning"
        >
          We couldn&apos;t check your account. Check your connection and try
          again.
        </p>
      ) : null}
    </div>
  );
}
