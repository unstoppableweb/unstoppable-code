'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useCapabilities, useOnboardingTipsStore } from '@canopy/app-state';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  ComposerNoticeClaimed,
  useComposerNoticeSlot,
} from '@canopy/ui-shared/components';
import { ComposerHint } from './ComposerHint';
import { ONBOARDING_TIP_COPY } from './tip-copy';

const TIP_ID = 'steer-by-default';

/** What decides whether the steer tip shows in one composer. */
export interface SteerByDefaultTipInputs {
  /** Labs "Steer by default" is on. */
  readonly steerByDefaultEnabled: boolean;
  /** The host keeps tip dismissals and they have been read. */
  readonly tipsReady: boolean;
  /** The person dismissed the tip (here, on another window or surface). */
  readonly dismissed: boolean;
  /** The composer is mounted, visible and accepting input. */
  readonly active: boolean;
  /** The host bound the "When a turn is running" picker. */
  readonly toggleBound: boolean;
  /** The composer has something to send (text or attachments). */
  readonly canSend: boolean;
  /** What a send now does to the running turn: the chat's send decision. */
  readonly runningTurnSendMode: SendWhileRunning;
  /** The tip already qualified for this chat in this composer. */
  readonly latched: boolean;
}

/**
 * Whether the tip may show (CAN-7355). It first qualifies while the person
 * writes a message the chat's send decision says will steer the running
 * turn, so the picker reaches that very send; once qualified it stays for
 * that chat until Got it, even after the picker switches to Queue.
 */
export function steerByDefaultTipQualifies(
  inputs: Omit<SteerByDefaultTipInputs, 'latched'>,
): boolean {
  return (
    steerByDefaultTipAllowed(inputs) &&
    inputs.canSend &&
    inputs.runningTurnSendMode === 'steer'
  );
}

function steerByDefaultTipAllowed(
  inputs: Omit<SteerByDefaultTipInputs, 'latched'>,
): boolean {
  return (
    inputs.steerByDefaultEnabled &&
    inputs.tipsReady &&
    !inputs.dismissed &&
    inputs.active &&
    inputs.toggleBound
  );
}

export function steerByDefaultTipVisible(
  inputs: SteerByDefaultTipInputs,
): boolean {
  return inputs.latched
    ? steerByDefaultTipAllowed(inputs)
    : steerByDefaultTipQualifies(inputs);
}

export interface SteerByDefaultTipViewProps {
  /** The "When a turn is running" picker, bound to the host's setting. */
  readonly toggle: ReactNode;
  readonly onDismiss: () => void;
  readonly appearance?: 'drawer' | 'notice';
}

/** The tip's surface: the approved copy, the picker, then Got it. */
export function SteerByDefaultTipView({
  toggle,
  onDismiss,
  appearance = 'drawer',
}: SteerByDefaultTipViewProps): JSX.Element {
  const copy = ONBOARDING_TIP_COPY[TIP_ID];
  return (
    <ComposerHint
      appearance={appearance}
      icon={copy.icon}
      title={copy.title({})}
      onDismiss={onDismiss}
      dismissAriaLabel="Dismiss steering tip"
      data-testid="steer-by-default-tip"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span>{copy.body({})}</span>
        {toggle}
      </span>
    </ComposerHint>
  );
}

/**
 * Which chat the tip already qualified for in one composer. The host holds
 * it, so the tip keeps its place when the composer moves it between its
 * drawer and notice placements (a remount).
 */
export interface SteerByDefaultTipLatch {
  readonly chatTargetKey: string | null;
  readonly latch: (chatTargetKey: string) => void;
}

/** One latch per composer; call it where the composer itself renders. */
export function useSteerByDefaultTipLatch(): SteerByDefaultTipLatch {
  const [chatTargetKey, setChatTargetKey] = useState<string | null>(null);
  const latch = useCallback((key: string): void => setChatTargetKey(key), []);
  return useMemo(() => ({ chatTargetKey, latch }), [chatTargetKey, latch]);
}

export interface SteerByDefaultTipProps {
  /** The chat this composer sends to; the tip qualifies per chat. */
  readonly chatTargetKey: string;
  /** The composer's `useSteerByDefaultTipLatch()`. */
  readonly latch: SteerByDefaultTipLatch;
  readonly runningTurnSendMode: SendWhileRunning;
  readonly steerByDefaultEnabled: boolean;
  readonly canSend: boolean;
  /** `useComposerHintActivity(...).active`. */
  readonly active: boolean;
  /**
   * The shared picker bound to the setting Settings shows, or `null` where
   * the host has none to offer; the tip never shows without it.
   */
  readonly toggle: ReactNode | null;
  readonly appearance?: 'drawer' | 'notice';
}

/**
 * The one-time heads-up that a send while a turn runs now steers it
 * (CAN-7355), with the "When a turn is running" picker so the person can
 * switch to Queue right there. Its dismissal lives in the shared onboarding
 * tips, so the desktop and Remote Control agree and "Show tips again"
 * brings it back. Takes the composer's one notice slot as a `turn` notice.
 */
export function SteerByDefaultTip({
  chatTargetKey,
  latch,
  runningTurnSendMode,
  steerByDefaultEnabled,
  canSend,
  active,
  toggle,
  appearance,
}: SteerByDefaultTipProps): JSX.Element | null {
  const keepsTips = useCapabilities().onboardingTips === true;
  const status = useOnboardingTipsStore((state) => state.status);
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const load = useOnboardingTipsStore((state) => state.load);
  const dismiss = useOnboardingTipsStore((state) => state.dismiss);
  useEffect(() => {
    if (keepsTips && steerByDefaultEnabled) load();
  }, [keepsTips, steerByDefaultEnabled, load]);

  const inputs = {
    steerByDefaultEnabled,
    tipsReady: keepsTips && status === 'ready',
    dismissed,
    active,
    toggleBound: toggle !== null,
    canSend,
    runningTurnSendMode,
  };
  const latched = latch.chatTargetKey === chatTargetKey;
  const qualifies = steerByDefaultTipQualifies(inputs);
  const latchChat = latch.latch;
  useEffect(() => {
    if (!latched && qualifies) latchChat(chatTargetKey);
  }, [latched, qualifies, latchChat, chatTargetKey]);
  // Qualifying counts as latched in this render already, so a send that
  // clears the draft before the effect runs still leaves the tip up.
  const visible = steerByDefaultTipVisible({
    ...inputs,
    latched: latched || qualifies,
  });
  const slot = useComposerNoticeSlot(visible ? 'steer-by-default' : null, {
    label: 'steer-by-default-tip',
  });
  if (!visible || slot !== 'shown') return null;
  return (
    <ComposerNoticeClaimed>
      <SteerByDefaultTipView
        toggle={toggle}
        onDismiss={(): void => dismiss(TIP_ID)}
        {...(appearance === undefined ? {} : { appearance })}
      />
    </ComposerNoticeClaimed>
  );
}
