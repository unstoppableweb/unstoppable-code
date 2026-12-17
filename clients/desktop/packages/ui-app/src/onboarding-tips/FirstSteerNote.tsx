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

/** The shared onboarding tip that records the note was seen (CAN-7355). */
const TIP_ID = 'steer-by-default' satisfies OnboardingTipId;

/** The message carrying the first-steer note (CAN-10306). */
export interface FirstSteerNoteAnchor {
  readonly messageId: string;
  /** Mounted notes drawing it now: its waiting row or its "Steered" title. */
  readonly onScreen: number;
  /** Change was pressed: the picker stays open as the row becomes a bubble. */
  readonly choosing: boolean;
  /**
   * The note saved the `steer-by-default` record: it reached the message's
   * "Steered" title (the turn took it as a steer), or Change was pressed.
   */
  readonly saved: boolean;
}

export type FirstSteerNoteEvent =
  /** Enter steered a send; its message id. */
  | { readonly kind: 'steered-send'; readonly messageId: string }
  /** A note for the message mounted, or unmounted. */
  | { readonly kind: 'drawn'; readonly messageId: string }
  | { readonly kind: 'undrawn'; readonly messageId: string }
  /** The note saved the record (title placement, or Change). */
  | {
      readonly kind: 'saved';
      readonly messageId: string;
      readonly choosing: boolean;
    }
  /**
   * The note lets go of its message: a saved note found the record cleared
   * (Show tips again), or another window saved it first.
   */
  | { readonly kind: 'reset'; readonly messageId: string };

/**
 * Every change to the note's message, in one place (CAN-10306). A new steer
 * takes the note unless the current one saved the record or is on screen.
 * Whatever else became of a message (withdrawn, refused, queued, edited,
 * unconfirmed, or picked up as a new turn rather than a steer) leaves its
 * note unmounted and unsaved, so the next steer gets it. Only this renderer's
 * memory holds the anchor; a restart keeps just the saved record.
 */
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

/**
 * The composer's call for a send Enter steered, with its message id. It
 * arms only while Labs "Steer by default" is on, the host keeps tips, they
 * have been read and the person has not seen the note (or dismissed the
 * banner it replaces).
 */
export function useFirstSteerNoteArming(
  steerByDefaultEnabled: boolean,
): (messageId: string) => void {
  const keepsTips = useCapabilities().onboardingTips === true;
  const ready = useOnboardingTipsStore((state) => state.status === 'ready');
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const load = useOnboardingTipsStore((state) => state.load);
  useEffect(() => {
    if (keepsTips && steerByDefaultEnabled) load();
  }, [keepsTips, steerByDefaultEnabled, load]);
  const eligible = keepsTips && steerByDefaultEnabled && ready && !dismissed;
  return useMemo(() => {
    if (!eligible) return ignoreSteeredSend;
    const { apply } = useFirstSteerNoteStore.getState();
    return (messageId: string): void =>
      apply({ kind: 'steered-send', messageId });
  }, [eligible]);
}

/**
 * Where the note draws: the picked-up message's title row, or the status line
 * of the row still waiting for the turn to take it.
 */
export type FirstSteerNotePlacement = 'title' | 'pending-row';

export interface FirstSteerNoteViewProps {
  readonly placement: FirstSteerNotePlacement;
  /** The "When a turn is running" picker, bound to the host's setting. */
  readonly toggle: ReactNode;
  /** The picker shows in place of Change. */
  readonly choosing: boolean;
  readonly onChange: () => void;
}

/**
 * The line a steered message wears the first time a send steers: what
 * changed, and Change, which opens the same picker Settings shows in place.
 */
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
        // The waiting row's status announces; Change and the picker stay
        // out of the live region.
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
          {/* "Change", not "Edit": it opens the "When a turn is running"
              setting's picker rather than editing content (Sergii's
              CAN-10306 wording). */}
          Change
        </Button>
      )}
    </span>
  );
}

const FirstSteerNoteToggleContext = createContext<ReactNode>(null);

/**
 * Supplies the "When a turn is running" picker to every note below it, for a
 * host whose picker lives with its chat view rather than its bubbles (web
 * Remote Control's account choice).
 */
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
  /** The message this badge belongs to. */
  readonly messageId: string;
  /**
   * `title` is the "Steered" title of a message the turn took as a steer,
   * so drawing the note there saves the record; the waiting row does not.
   */
  readonly placement: FirstSteerNotePlacement;
  /** The picker; defaults to the nearest `FirstSteerNoteToggleProvider`'s. */
  readonly toggle?: ReactNode;
  /** The ordinary steering badge, for every other message. */
  readonly children: ReactNode;
}

/**
 * The first-steer note on its own message, else the ordinary badge. Only the
 * anchored message reads the tips store, so a bubble pays nothing and needs
 * no client otherwise; arming happens only under a client.
 */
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
  // While tips reload (a new source) the record is unknown: decide nothing.
  const ready = useOnboardingTipsStore((state) => state.status === 'ready');
  // The record is written synchronously before the note is marked saved, so
  // a saved note without it means Show tips again cleared it, and an unsaved
  // note with it means another window saw the note first. Either way this
  // note lets go of its message.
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
