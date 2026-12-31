import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { NativeAccountProvider } from '@canopy/desktop-shared/types';
import {
  chatBannerKey,
  useAiCreditsBannerStore,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';
import type { SubscriptionSwitchOutcome } from './AiCreditsRoutingStatusBanner';

interface UseSubscriptionSwitchInput {
  target: ChatBannerTarget | null;
  provider: NativeAccountProvider | undefined;
  framework: 'subscription' | 'ai-credits' | null;
  turnActive: boolean;
  selectSubscription: (target: ChatBannerTarget) => void;
  focusComposer: () => void;
}

interface UseSubscriptionSwitchResult {
  switchToSubscription: (outcome: SubscriptionSwitchOutcome) => void;
  availabilityNoticeProvider: NativeAccountProvider | null;
  dismissAvailabilityNotice: () => void;
}

interface PendingSwitch {
  targetKey: string;
  outcome: SubscriptionSwitchOutcome;
}

export function useSubscriptionSwitch({
  target,
  provider,
  framework,
  turnActive,
  selectSubscription,
  focusComposer,
}: UseSubscriptionSwitchInput): UseSubscriptionSwitchResult {
  const restoreUsageLimit = useAiCreditsBannerStore(
    (state) => state.restoreUsageLimit,
  );
  const targetKey = target ? chatBannerKey(target) : null;
  const latestRef = useRef({ target, targetKey, provider, framework });
  latestRef.current = { target, targetKey, provider, framework };
  const focusComposerRef = useRef(focusComposer);
  focusComposerRef.current = focusComposer;

  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const pendingRef = useRef<PendingSwitch | null>(null);
  const [notice, setNotice] = useState<{
    targetKey: string;
    provider: NativeAccountProvider;
  } | null>(null);
  const focusFrameRef = useRef<number | null>(null);

  const switchToSubscription = useCallback(
    (outcome: SubscriptionSwitchOutcome): void => {
      const current = latestRef.current;
      if (
        !current.target ||
        !current.targetKey ||
        pendingRef.current ||
        outcome.targetKey !== current.targetKey ||
        current.framework !== 'ai-credits'
      )
        return;
      if (outcome.provider !== current.provider) return;
      if (
        outcome.kind === 'limited' &&
        (!Number.isFinite(new Date(outcome.resetAt).getTime()) ||
          outcome.resetAt <= Date.now())
      )
        return;
      const next = { targetKey: current.targetKey, outcome };
      pendingRef.current = next;
      setPending(next);
      setNotice(null);
      try {
        selectSubscription(current.target);
      } catch {
        pendingRef.current = null;
        setPending(null);
      }
    },
    [selectSubscription],
  );

  useLayoutEffect(() => {
    if (!pending) return;
    pendingRef.current = null;
    setPending(null);
    if (
      !target ||
      pending.targetKey !== targetKey ||
      pending.outcome.provider !== provider ||
      framework !== 'subscription'
    ) {
      return;
    }
    const { outcome } = pending;
    if (outcome.kind === 'limited') {
      if (outcome.resetAt <= Date.now()) return;
      restoreUsageLimit(target, {
        provider: outcome.provider,
        resetsAt: outcome.resetAt,
      });
    } else if (outcome.kind === 'unknown') {
      setNotice({ targetKey: pending.targetKey, provider: outcome.provider });
    }
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current);
    }
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      if (
        latestRef.current.targetKey === pending.targetKey &&
        latestRef.current.provider === outcome.provider &&
        latestRef.current.framework === 'subscription'
      ) {
        focusComposerRef.current();
      }
    });
  }, [framework, pending, provider, restoreUsageLimit, target, targetKey]);

  useEffect(
    () => (): void => {
      if (focusFrameRef.current !== null) {
        cancelAnimationFrame(focusFrameRef.current);
        focusFrameRef.current = null;
      }
    },
    [targetKey, provider],
  );

  useEffect(() => {
    if (turnActive) setNotice(null);
  }, [turnActive]);

  const dismissAvailabilityNotice = useCallback((): void => {
    setNotice(null);
  }, []);

  return {
    switchToSubscription,
    availabilityNoticeProvider:
      notice !== null &&
      notice.targetKey === targetKey &&
      notice.provider === provider &&
      framework === 'subscription'
        ? notice.provider
        : null,
    dismissAvailabilityNotice,
  };
}
