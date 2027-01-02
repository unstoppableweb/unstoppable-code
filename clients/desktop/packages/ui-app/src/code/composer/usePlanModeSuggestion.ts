'use client';

import {
  isPlanModeHintAvailable,
  type PlanModeHintStore,
} from '@canopy/app-state';
import { useComposerTipClaim } from '@canopy/ui-shared/components';
import {
  PLAN_MODE_SUGGESTION_DEBOUNCE_MS,
  isLongMultiStepPrompt,
} from '@canopy/ui-shared/lib';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SuggestionsClaimApi } from '../../suggestions/SuggestionsProvider';
import {
  useSuggestionClaim,
  useSuggestionEligible,
} from '../../suggestions/useSuggestionClaim';

export interface UsePlanModeSuggestionOptions {
  suggestionsClaimApi?: SuggestionsClaimApi | null;
  text: string;
  draftKey: string;
  activationKey?: string;
  planMode: boolean;
  planAvailable: boolean;
  planReadOnly: boolean;
  pipelineMode: boolean;
  active: boolean;
  composing: boolean;
  store: PlanModeHintStore | null;
  onEnablePlanMode: () => boolean | Promise<boolean>;
  onShown?: () => void;
  onAccepted?: () => void;
  onDismissed?: () => void;
  focusComposer?: () => void;
}

export interface PlanModeSuggestion {
  visible: boolean;
  pending: boolean;
  accept: () => Promise<void>;
  dismiss: () => void;
}

interface DraftSession {
  key: string;
  scope: PlanModeHintStore | null;
  done: boolean;
  presented: boolean;
}

const NO_STORE_SUBSCRIPTION = (): (() => void) => () => undefined;

export function usePlanModeSuggestion({
  suggestionsClaimApi,
  text,
  draftKey,
  activationKey,
  planMode,
  planAvailable,
  planReadOnly,
  pipelineMode,
  active,
  composing,
  store,
  onEnablePlanMode,
  onShown,
  onAccepted,
  onDismissed,
  focusComposer,
}: UsePlanModeSuggestionOptions): PlanModeSuggestion {
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      store === null ? (): void => undefined : store.subscribe(listener),
    [store],
  );
  const available = useSyncExternalStore(
    store === null ? NO_STORE_SUBSCRIPTION : subscribe,
    () => store !== null && isPlanModeHintAvailable(store.getState()),
    () => false,
  );
  const gate =
    available &&
    active &&
    planAvailable &&
    !planReadOnly &&
    !planMode &&
    !pipelineMode &&
    !composing;

  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState(false);
  const session = useRef<DraftSession>({
    key: draftKey,
    scope: store,
    done: false,
    presented: false,
  });
  const activationAllowed =
    active && planAvailable && !planReadOnly && !pipelineMode && !composing;
  const awaitingActivation = pending && available && activationAllowed;
  const presentationGate = gate || awaitingActivation;
  const wantsTip =
    presentationGate &&
    (session.current.key !== draftKey ||
      session.current.scope !== store ||
      !session.current.done) &&
    isLongMultiStepPrompt(text);
  const sharedEligible = useSuggestionEligible(
    'plan-mode-hint',
    suggestionsClaimApi,
  );
  const [composerSlotReleasedFor, setComposerSlotReleasedFor] = useState<
    string | null
  >(null);
  const { visible: localTipAllowed, isVisible: isLocalTipAllowed } =
    useComposerTipClaim(
      'plan-mode',
      wantsTip && sharedEligible && composerSlotReleasedFor !== draftKey,
    );
  const sharedClaim = useSuggestionClaim(
    'plan-mode-hint',
    wantsTip && sharedEligible && localTipAllowed,
    draftKey,
    undefined,
    suggestionsClaimApi,
  );
  const tipAllowed = localTipAllowed && sharedClaim.allowed;
  const sharedRefused = localTipAllowed && sharedClaim.status === 'refused';
  useEffect(() => {
    if (sharedRefused) setComposerSlotReleasedFor(draftKey);
  }, [sharedRefused, draftKey]);
  const isSharedTipAllowed = sharedClaim.isAllowed;
  const isTipAllowed = useCallback(
    (): boolean => isLocalTipAllowed() && isSharedTipAllowed(),
    [isLocalTipAllowed, isSharedTipAllowed],
  );
  const confirmSharedShown = sharedClaim.confirmShown;
  const dismissShared = sharedClaim.dismiss;
  const latest = useRef({
    draftKey,
    activationKey,
    gate,
    visible: visible && tipAllowed,
    store,
    activationAllowed,
    text,
  });
  latest.current = {
    draftKey,
    activationKey,
    gate,
    visible: visible && tipAllowed,
    store,
    activationAllowed,
    text,
  };
  const activating = useRef(false);
  const activationId = useRef(0);
  const callbacks = useRef({
    onEnablePlanMode,
    onShown,
    onAccepted,
    onDismissed,
    focusComposer,
  });
  callbacks.current = {
    onEnablePlanMode,
    onShown,
    onAccepted,
    onDismissed,
    focusComposer,
  };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    activationId.current += 1;
    activating.current = false;
    setPending(false);
  }, [activationKey]);

  const empty = text.trim() === '';
  useEffect(() => {
    const replaced =
      session.current.key !== draftKey || session.current.scope !== store;
    if (replaced || empty) {
      session.current = {
        key: draftKey,
        scope: store,
        done: false,
        presented: false,
      };
      activationId.current += 1;
      activating.current = false;
      setPending(false);
      setVisible(false);
      if (empty) return undefined;
    }
    if (!replaced && visible) {
      if (!presentationGate || !isLongMultiStepPrompt(text)) {
        session.current.done = true;
        setVisible(false);
      }
      if (!tipAllowed) setVisible(false);
      return undefined;
    }
    if (!tipAllowed) {
      if (visible) setVisible(false);
      return undefined;
    }
    if (session.current.done || !gate || composing) return undefined;
    const timer = setTimeout(() => {
      if (
        session.current.done ||
        session.current.key !== draftKey ||
        !isLongMultiStepPrompt(text)
      ) {
        return;
      }
      setVisible(true);
    }, PLAN_MODE_SUGGESTION_DEBOUNCE_MS);
    return (): void => clearTimeout(timer);
  }, [
    text,
    empty,
    draftKey,
    gate,
    presentationGate,
    tipAllowed,
    composing,
    visible,
    store,
  ]);

  const actuallyVisible =
    visible &&
    tipAllowed &&
    presentationGate &&
    session.current.key === draftKey &&
    session.current.scope === store &&
    isLongMultiStepPrompt(text);
  useEffect(() => {
    if (!actuallyVisible || !isTipAllowed() || session.current.presented)
      return;
    session.current.presented = true;
    confirmSharedShown();
    callbacks.current.onShown?.();
    void store?.getState().markShown();
  }, [actuallyVisible, isTipAllowed, store, confirmSharedShown]);

  const accept = useCallback(async () => {
    const {
      draftKey: key,
      activationKey: enableKey,
      gate: open,
      visible: shown,
      store: scope,
      text: draft,
    } = latest.current;
    if (
      !shown ||
      !open ||
      !isTipAllowed() ||
      activating.current ||
      !isLongMultiStepPrompt(draft)
    )
      return;
    const acceptedSession = session.current;
    const generation = scope?.getState().record?.generation;
    const attempt = ++activationId.current;
    activating.current = true;
    setPending(true);
    let enabled = false;
    try {
      enabled = await callbacks.current.onEnablePlanMode();
    } catch {
      enabled = false;
    }
    if (activationId.current !== attempt) return;
    activating.current = false;
    if (!mounted.current) return;
    setPending(false);
    if (
      !enabled ||
      !isTipAllowed() ||
      session.current !== acceptedSession ||
      latest.current.draftKey !== key ||
      latest.current.activationKey !== enableKey ||
      latest.current.store !== scope ||
      scope?.getState().record?.generation !== generation ||
      !latest.current.activationAllowed ||
      !isLongMultiStepPrompt(latest.current.text)
    )
      return;
    session.current.done = true;
    setVisible(false);
    void store?.getState().markTried();
    callbacks.current.onAccepted?.();
    callbacks.current.focusComposer?.();
  }, [store, isTipAllowed]);

  const dismiss = useCallback(() => {
    if (!latest.current.visible || !latest.current.gate || !isTipAllowed())
      return;
    session.current.done = true;
    setVisible(false);
    void store?.getState().markDismissed();
    dismissShared();
    callbacks.current.onDismissed?.();
    callbacks.current.focusComposer?.();
  }, [store, isTipAllowed, dismissShared]);

  return { visible: actuallyVisible, pending, accept, dismiss };
}
