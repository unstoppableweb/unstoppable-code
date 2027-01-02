import {
  hasEscapeEnabledOverlay,
  subscribeOverlayStack,
} from '@canopy/ui-shared/components';
import {
  isResumePending,
  subscribeResumePending,
} from '@/lib/resume-lifecycle';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  isAutomaticPending,
  useReleaseHighlightsStore,
} from '@/stores/releaseHighlightsStore';
import {
  hasComposerDraft,
  isComposerFocused,
  watchComposerDrafts,
} from './composer-activity';
import {
  decidePresentation,
  type PresentationBlocker,
  type PresentationGateDecision,
} from './presentation-gate';
import { watchPresentationMilestones } from './presentation-milestones';

const OPEN_MODAL_SELECTOR =
  '[data-canopy-overlay-root="modal"], [role="dialog"][aria-modal="true"]';

export const BLOCKED_RECHECK_MS = 2_000;

const INTERACTION_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const;

export interface AutomaticPresentationController {
  readonly noteInteraction: () => void;
  readonly reevaluate: () => void;
  readonly dispose: () => void;
}

export interface AutomaticPresentationControllerOptions {
  readonly now?: () => number;
  readonly isReady?: () => boolean;
}

export function createAutomaticPresentationController(
  doc: Document,
  options: AutomaticPresentationControllerOptions = {},
): AutomaticPresentationController {
  const view = doc.defaultView ?? window;
  const now = options.now ?? ((): number => view.performance.now());
  let disposed = false;
  let scheduled = false;
  const generation = useReleaseHighlightsStore.getState().automaticGeneration;
  function isCurrent(): boolean {
    const state = useReleaseHighlightsStore.getState();
    return (
      !disposed &&
      state.automaticGeneration === generation &&
      isAutomaticPending(state.automaticStatus)
    );
  }
  let quietTimer: number | null = null;
  let safetyInterval: number | null = null;
  let focusOutTimer: number | null = null;

  function stateBlockers(): PresentationBlocker[] {
    const { automaticStatus, queued, presentation, automaticGate } =
      useReleaseHighlightsStore.getState();
    const blockers: PresentationBlocker[] = [];
    if (
      options.isReady?.() === false ||
      automaticStatus !== 'queued' ||
      queued === null ||
      presentation
    ) {
      blockers.push('not-queued');
    }
    if (useNavigationStore.getState().settingsOpen) blockers.push('overlay');
    if (isResumePending()) blockers.push('resume-pending');
    if (automaticGate.composing) blockers.push('composing');
    return blockers;
  }

  function domBlockers(): PresentationBlocker[] {
    const blockers: PresentationBlocker[] = [];
    if (
      doc.querySelector(OPEN_MODAL_SELECTOR) !== null ||
      hasEscapeEnabledOverlay(doc)
    ) {
      blockers.push('overlay');
    }
    if (doc.visibilityState !== 'visible' || !doc.hasFocus()) {
      blockers.push('background');
    }
    if (isComposerFocused(doc)) blockers.push('composer-focus');
    if (hasComposerDraft(doc)) blockers.push('composer-draft');
    return blockers;
  }

  function decide(): PresentationGateDecision {
    const { automaticGate } = useReleaseHighlightsStore.getState();
    const base = {
      deferred: automaticGate.deferred,
      milestoneArmed: automaticGate.milestoneArmed,
      lastInteractionAt: automaticGate.lastInteractionAt,
      now: now(),
    };
    const cheap = decidePresentation({ ...base, blockers: stateBlockers() });
    if (cheap.action !== 'present') return cheap;
    return decidePresentation({ ...base, blockers: domBlockers() });
  }

  function clearQuietTimer(): void {
    if (quietTimer === null) return;
    view.clearTimeout(quietTimer);
    quietTimer = null;
  }

  function setSafetyInterval(active: boolean): void {
    if (active && safetyInterval === null) {
      safetyInterval = view.setInterval(reevaluate, BLOCKED_RECHECK_MS);
    } else if (!active && safetyInterval !== null) {
      view.clearInterval(safetyInterval);
      safetyInterval = null;
    }
  }

  function evaluate(): void {
    scheduled = false;
    if (!isCurrent()) return;
    clearQuietTimer();
    const decision = decide();
    if (decision.action === 'present') {
      setSafetyInterval(false);
      useReleaseHighlightsStore.getState().presentQueuedAutomatic();
      return;
    }
    if (decision.action === 'defer') {
      setSafetyInterval(false);
      return;
    }
    if (decision.delayMs !== undefined) {
      setSafetyInterval(false);
      quietTimer = view.setTimeout(evaluate, decision.delayMs);
      return;
    }
    const { automaticStatus } = useReleaseHighlightsStore.getState();
    setSafetyInterval(automaticStatus === 'queued');
  }

  function reevaluate(): void {
    if (!isCurrent() || scheduled) return;
    scheduled = true;
    queueMicrotask(evaluate);
  }

  function noteInteraction(): void {
    if (!isCurrent()) return;
    useReleaseHighlightsStore.getState().noteAutomaticInteraction(now());
    if (quietTimer === null) reevaluate();
  }

  const onInteraction = (): void => noteInteraction();
  const onPointerMove = (event: PointerEvent): void => {
    if (!isCurrent()) return;
    const { lastPointer } = useReleaseHighlightsStore.getState().automaticGate;
    if (
      lastPointer !== null &&
      lastPointer.x === event.clientX &&
      lastPointer.y === event.clientY
    )
      return;
    useReleaseHighlightsStore
      .getState()
      .noteAutomaticInteraction(now(), { x: event.clientX, y: event.clientY });
    if (quietTimer === null) reevaluate();
  };
  const onCompositionStart = (): void => {
    if (!isCurrent()) return;
    useReleaseHighlightsStore.getState().noteAutomaticComposition(true);
    noteInteraction();
  };
  const onCompositionEnd = (): void => {
    if (!isCurrent()) return;
    useReleaseHighlightsStore.getState().noteAutomaticComposition(false);
    reevaluate();
  };
  const onFocusOut = (): void => {
    if (focusOutTimer !== null) view.clearTimeout(focusOutTimer);
    focusOutTimer = view.setTimeout((): void => {
      focusOutTimer = null;
      reevaluate();
    }, 0);
  };

  const capture = { capture: true, passive: true } as const;
  for (const type of INTERACTION_EVENTS) {
    doc.addEventListener(type, onInteraction, capture);
  }
  doc.addEventListener('pointermove', onPointerMove, capture);
  doc.addEventListener('compositionstart', onCompositionStart, capture);
  doc.addEventListener('compositionend', onCompositionEnd, capture);
  doc.addEventListener('focusin', reevaluate, capture);
  doc.addEventListener('focusout', onFocusOut, capture);
  doc.addEventListener('visibilitychange', reevaluate);
  view.addEventListener('focus', reevaluate);
  view.addEventListener('blur', reevaluate);

  const bodyObserver = new view.MutationObserver(reevaluate);
  if (doc.body) bodyObserver.observe(doc.body, { childList: true });

  const unsubscribes = [
    watchComposerDrafts(doc, reevaluate),
    subscribeOverlayStack(doc, reevaluate),
    subscribeResumePending(reevaluate),
    useReleaseHighlightsStore.subscribe((state, previous): void => {
      if (
        state.automaticStatus !== previous.automaticStatus ||
        state.automaticGeneration !== previous.automaticGeneration ||
        state.queued !== previous.queued ||
        state.presentation !== previous.presentation ||
        state.automaticGate.deferred !== previous.automaticGate.deferred ||
        state.automaticGate.milestoneArmed !==
          previous.automaticGate.milestoneArmed ||
        state.automaticGate.composing !== previous.automaticGate.composing
      )
        reevaluate();
    }),
    useNavigationStore.subscribe((state, previous): void => {
      if (state.settingsOpen !== previous.settingsOpen) reevaluate();
    }),
    watchPresentationMilestones({
      watchAcceptedTurns:
        !useReleaseHighlightsStore.getState().automaticGate
          .acceptedTurnObserved,
      onAcceptedTurn: (): void => {
        if (!isCurrent()) return;
        useReleaseHighlightsStore.getState().noteAutomaticAcceptedTurn();
        reevaluate();
      },
      onInteraction: noteInteraction,
      onMilestone: (): void => {
        if (!isCurrent()) return;
        useReleaseHighlightsStore.getState().noteAutomaticMilestone();
        reevaluate();
      },
    }),
  ];

  reevaluate();

  return {
    noteInteraction,
    reevaluate,
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      for (const type of INTERACTION_EVENTS) {
        doc.removeEventListener(type, onInteraction, capture);
      }
      doc.removeEventListener('pointermove', onPointerMove, capture);
      doc.removeEventListener('compositionstart', onCompositionStart, capture);
      doc.removeEventListener('compositionend', onCompositionEnd, capture);
      doc.removeEventListener('focusin', reevaluate, capture);
      doc.removeEventListener('focusout', onFocusOut, capture);
      doc.removeEventListener('visibilitychange', reevaluate);
      view.removeEventListener('focus', reevaluate);
      view.removeEventListener('blur', reevaluate);
      bodyObserver.disconnect();
      for (const unsubscribe of unsubscribes) unsubscribe();
      clearQuietTimer();
      setSafetyInterval(false);
      if (focusOutTimer !== null) view.clearTimeout(focusOutTimer);
    },
  };
}
