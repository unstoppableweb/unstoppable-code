'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { create } from 'zustand';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import { useCapabilities, useOnboardingTipsStore } from '@canopy/app-state';
import { Button } from '@canopy/ui-shared/components';
import { SteerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { CHAT_META_TEXT_CLASS } from '@canopy/ui-shared/components/chat';
import { ONBOARDING_TIP_COPY } from './tip-copy';

const TIP_ID = 'steer-by-default' satisfies OnboardingTipId;

export interface FirstSteerNoteAnchor {
  readonly messageId: string;
  readonly onScreen: number;
  readonly choosing: boolean;
  readonly saved: boolean;
}

export type FirstSteerNoteEvent =
  | { readonly kind: 'steered-send'; readonly messageId: string }
  | { readonly kind: 'drawn'; readonly messageId: string }
  | { readonly kind: 'undrawn'; readonly messageId: string }
  | {
      readonly kind: 'saved';
      readonly messageId: string;
      readonly choosing: boolean;
    }
  | { readonly kind: 'reset'; readonly messageId: string };

export function nextFirstSteerNoteAnchor(
  anchor: FirstSteerNoteAnchor | null,
  event: FirstSteerNoteEvent,
): FirstSteerNoteAnchor | null {
  if (event.kind === 'steered-send') {
    if (anchor !== null && (anchor.saved || anchor.onScreen > 0)) return anchor;
    return {
      messageId: event.messageId,
      onScreen: 0,
      choosing: false,
      saved: false,
    };
  }
  if (anchor?.messageId !== event.messageId) return anchor;
  switch (event.kind) {
    case 'drawn':
      return { ...anchor, onScreen: anchor.onScreen + 1 };
    case 'undrawn':
      return { ...anchor, onScreen: Math.max(0, anchor.onScreen - 1) };
    case 'saved':
      return {
        ...anchor,
        saved: true,
        choosing: anchor.choosing || event.choosing,
      };
    case 'reset':
      return null;
  }
}

interface FirstSteerNoteState {
  readonly anchor: FirstSteerNoteAnchor | null;
  readonly apply: (event: FirstSteerNoteEvent) => void;
}

const useFirstSteerNoteStore = create<FirstSteerNoteState>()((set) => ({
  anchor: null,
  apply: (event): void =>
    set((state) => {
      const anchor = nextFirstSteerNoteAnchor(state.anchor, event);
      return anchor === state.anchor ? state : { anchor };
    }),
}));

const ignoreSteeredSend = (): void => {};

export function useFirstSteerNoteArming(): (messageId: string) => void {
  const keepsTips = useCapabilities().onboardingTips === true;
  const ready = useOnboardingTipsStore((state) => state.status === 'ready');
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const load = useOnboardingTipsStore((state) => state.load);
  useEffect(() => {
    if (keepsTips) load();
  }, [keepsTips, load]);
  const eligible = keepsTips && ready && !dismissed;
  return useMemo(() => {
    if (!eligible) return ignoreSteeredSend;
    const { apply } = useFirstSteerNoteStore.getState();
    return (messageId: string): void =>
      apply({ kind: 'steered-send', messageId });
  }, [eligible]);
}

export type FirstSteerNotePlacement = 'title' | 'pending-row';

export interface FirstSteerNoteViewProps {
  readonly placement: FirstSteerNotePlacement;
  readonly toggle: ReactNode;
  readonly choosing: boolean;
  readonly onChange: () => void;
}

export function FirstSteerNoteView({
  placement,
  toggle,
  choosing,
  onChange,
}: FirstSteerNoteViewProps): JSX.Element {
  return (
    <span
      data-testid="first-steer-note"
      className={
        placement === 'title'
          ? `pb-1 flex flex-wrap items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`
          : 'inline-flex flex-wrap items-center gap-1.5'
      }
    >
      {placement === 'title' ? (
        <SteerIcon size="sm" className="shrink-0" />
      ) : null}
      {placement === 'title' ? (
        <span>{ONBOARDING_TIP_COPY[TIP_ID].title({})}</span>
      ) : (
        <span role="status" aria-live="polite">
          {ONBOARDING_TIP_COPY[TIP_ID].title({})}
        </span>
      )}
      {choosing ? (
        toggle
      ) : (
        <Button
          variant="link"
          data-testid="first-steer-note-change"
          onClick={onChange}
        >
          Change
        </Button>
      )}
    </span>
  );
}

const FirstSteerNoteToggleContext = createContext<ReactNode>(null);

export function FirstSteerNoteToggleProvider({
  toggle,
  children,
}: {
  readonly toggle: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <FirstSteerNoteToggleContext.Provider value={toggle}>
      {children}
    </FirstSteerNoteToggleContext.Provider>
  );
}

export interface FirstSteerNoteOrProps {
  readonly messageId: string;
  readonly placement: FirstSteerNotePlacement;
  readonly toggle?: ReactNode;
  readonly children: ReactNode;
}

export function FirstSteerNoteOr({
  messageId,
  placement,
  toggle,
  children,
}: FirstSteerNoteOrProps): JSX.Element {
  const anchor = useFirstSteerNoteStore((state) =>
    state.anchor?.messageId === messageId ? state.anchor : null,
  );
  const contextToggle = useContext(FirstSteerNoteToggleContext);
  if (anchor === null) return <>{children}</>;
  return (
    <AnchoredFirstSteerNote
      anchor={anchor}
      placement={placement}
      toggle={toggle ?? contextToggle}
    >
      {children}
    </AnchoredFirstSteerNote>
  );
}

function AnchoredFirstSteerNote({
  anchor,
  placement,
  toggle,
  children,
}: {
  readonly anchor: FirstSteerNoteAnchor;
  readonly placement: FirstSteerNotePlacement;
  readonly toggle: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const { messageId, saved } = anchor;
  const apply = useFirstSteerNoteStore((state) => state.apply);
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const dismiss = useOnboardingTipsStore((state) => state.dismiss);
  const ready = useOnboardingTipsStore((state) => state.status === 'ready');
  const visible = ready && saved === dismissed;
  const released = ready && saved !== dismissed;
  useEffect(() => {
    if (released) apply({ kind: 'reset', messageId });
  }, [released, apply, messageId]);
  useEffect(() => {
    if (!visible) return;
    apply({ kind: 'drawn', messageId });
    return (): void => apply({ kind: 'undrawn', messageId });
  }, [visible, apply, messageId]);
  useEffect(() => {
    if (!visible || saved || placement !== 'title') return;
    dismiss(TIP_ID);
    apply({ kind: 'saved', messageId, choosing: false });
  }, [visible, saved, placement, dismiss, apply, messageId]);
  if (!visible) return <>{children}</>;
  return (
    <FirstSteerNoteView
      placement={placement}
      toggle={toggle}
      choosing={anchor.choosing}
      onChange={(): void => {
        if (!saved) dismiss(TIP_ID);
        apply({ kind: 'saved', messageId, choosing: true });
      }}
    />
  );
}
