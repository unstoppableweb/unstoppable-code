import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  useSyncExternalStore,
} from 'react';
import { Button } from '../../primitives/Button';
import { DialogModal } from '../../primitives/DialogModal';
import { Heading } from '../../primitives/Heading';
import { OverlayScrollArea } from '../../primitives/OverlayScrollArea';
import { HAIRLINE_INSET_RING_CLASS } from '../../lib/row-chips';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { formatShortcut } from '../../lib/shortcuts';
import { CtaLabel } from './CtaLabel';
import {
  drawerEasing,
  prefersReducedMotion,
  STEP_ENTER_CLASS,
  type OnboardingDirection,
} from './motion';
import {
  OnboardingGitGate,
  type OnboardingGitGateProps,
} from './OnboardingGitGate';
import { StepDots } from './StepDots';
import { StepPanel } from './StepPanel';
import { preloadOnboardingWelcomeScene } from './OnboardingWelcomeScene';

/** The action at the trailing end of the actions' row; ⌘↵ runs it too. */
export interface OnboardingPrimaryAction {
  readonly label: string;
  /** Skip, in the primary action's place, is the quieter secondary. */
  readonly quiet?: boolean;
  readonly disabled?: boolean;
  readonly run: () => void;
}

/** What one step puts in the dialog's right section. */
export interface OnboardingStepParts {
  readonly content: ReactNode;
  /** The content fills the section edge to edge (the role bubbles). */
  readonly bleed?: boolean;
  readonly hint?: ReactNode;
  /** A field in the dots' place, in line with the action. */
  readonly field?: ReactNode;
  readonly primary?: OnboardingPrimaryAction;
  /** In the action's place when there is no primary (a screen's own). */
  readonly action?: ReactNode;
  /**
   * The opening step: no step dots and no rule over the actions, only its
   * button, since nothing has started yet.
   */
  readonly intro?: boolean;
}

export interface OnboardingStepView {
  /** Changes with the step, so the new content plays its arrival. */
  readonly key: string;
  /** Where the step sits among the ones the dots count, and how many. */
  readonly index: number;
  readonly count: number;
  readonly title: string;
  /**
   * The title is a name the person typed (the Orchestrator's): session
   * replay masks it.
   */
  readonly privateTitle?: boolean;
  /** A short line right under the title, such as the bot's role. */
  readonly subtitle?: string;
  readonly description: string;
  /** The mark over the title: the brand's, a step's own, or an agent's. */
  readonly mark: ReactNode;
  /** More under the description, such as the welcome step's points. */
  readonly detail?: ReactNode;
  /** The card's foot: the terms on the first step, a hint on others. */
  readonly foot?: ReactNode;
  readonly parts: OnboardingStepParts;
  /** The way back from this step, or a screen's own Cancel. */
  readonly back?: { readonly label: string; readonly run: () => void };
}

export interface OnboardingGateView extends Omit<
  OnboardingGitGateProps,
  'actions' | 'titleId'
> {
  readonly primary?: OnboardingPrimaryAction;
}

export interface SplitStepOnboardingDialogProps {
  readonly titleId: string;
  /** While Git is missing: the narrow one-card gate, in place of the steps. */
  readonly gate: OnboardingGateView | null;
  readonly step: OnboardingStepView;
  readonly direction: OnboardingDirection;
  /** Every label the main button takes, so it keeps one width. */
  readonly ctaLabels: readonly string[];
  /** A drawing over the card's empty lower part; it takes no pointer. */
  readonly cardArt?: ReactNode;
  /** Mount inside a positioned parent instead of over the window. */
  readonly containment?: 'window' | 'parent';
}

/**
 * The first-run onboarding: one dialog over the app that cannot be
 * dismissed. 768×560 with two equal 380px halves: a card on the left
 * (mark, title, description, foot) and the step's section on the right
 * (its content over the actions' row). While Git is missing the dialog is
 * the card alone, `sm` wide, holding the Git gate; passing the gate widens
 * the dialog from its centre as the section grows in from its right edge,
 * and going back narrows it the same way.
 */
/**
 * The window is little bigger than the dialog (768 by 560): within 48px of
 * it on either side. The dialog then fills the window instead of floating in
 * a thin frame of the app behind it.
 */
const FILL_WINDOW_QUERY = '(max-width: 863px), (max-height: 655px)';

function subscribeFill(change: () => void): () => void {
  const query = window.matchMedia(FILL_WINDOW_QUERY);
  query.addEventListener('change', change);
  return (): void => query.removeEventListener('change', change);
}

/**
 * While the section grows or folds, it is cut at its left edge only, where it
 * meets the card beside it. The other edges stay the dialog's, as when it is
 * still: the welcome picture runs to the dialog's rounded edge throughout,
 * never stopping short at the section's own.
 */
/**
 * What keeps Enter for itself on the opening step: a link opens, a switch
 * flips, a button presses and a field takes the key.
 */
const ENTER_KEEPS_ITS_JOB =
  'a[href], button, [role="switch"], [role="button"], input, select, textarea';

const LEFT_EDGE_CLIP = 'inset(-100vh -100vw -100vh 0)';

function useFillsWindow(): boolean {
  return useSyncExternalStore(
    subscribeFill,
    () => window.matchMedia(FILL_WINDOW_QUERY).matches,
    () => false,
  );
}

export function SplitStepOnboardingDialog({
  titleId,
  gate,
  step,
  direction,
  ctaLabels,
  cardArt,
  containment = 'window',
}: SplitStepOnboardingDialogProps): JSX.Element {
  const blocked = gate !== null;
  // Going back to the gate, the section folds away rather than vanishing:
  // it stays, as it last was, while it goes.
  const [closingPanel, setClosingPanel] = useState(false);
  const [wasGate, setWasGate] = useState(blocked);
  if (wasGate !== blocked) {
    setWasGate(blocked);
    setClosingPanel(blocked);
  }
  const panelBox = useRef<HTMLDivElement>(null);
  const tray = useRef<HTMLDivElement>(null);
  const fills = useFillsWindow();
  // The welcome picture loads while the Git step (or the first moments)
  // show, so the welcome step draws it at once.
  useEffect(() => {
    void preloadOnboardingWelcomeScene();
  }, []);
  const lastPanel = useRef<ReactNode>(null);
  const gateSize = useRef({ width: 0, height: 0 });
  const wasBlocked = useRef(blocked);

  // Passing the gate: the section grows in from the dialog's right edge as
  // the dialog widens from its centre (500ms, `ease-drawer`); the step
  // inside keeps its final size throughout, held by the box's right edge
  // and clipped at its left, so nothing in it lays out again: the widening
  // reveals it, with no fade. Under reduced motion it is there at once.
  useLayoutEffect(() => {
    const opened = wasBlocked.current && !blocked;
    wasBlocked.current = blocked;
    const dialog = tray.current?.closest('[role="dialog"]');
    // Layout sizes, not the painted box: the card's own open motion scales
    // it from 96%, and a size read mid-open would start the widening from
    // there, so the card would snap smaller before it grows.
    if (blocked && !closingPanel && dialog instanceof HTMLElement) {
      gateSize.current = {
        width: dialog.offsetWidth,
        height: dialog.offsetHeight,
      };
    }
    const box = panelBox.current;
    const inner = box?.firstElementChild;
    if (!opened || !box || !(inner instanceof HTMLElement)) return;
    const { width, height } = box.getBoundingClientRect();
    const easing = drawerEasing(box);
    const reduce = prefersReducedMotion();
    const animations: Animation[] = [];
    if (!reduce) {
      inner.style.width = `${String(width)}px`;
      inner.style.height = `${String(height)}px`;
      inner.style.flexShrink = '0';
      box.style.clipPath = LEFT_EDGE_CLIP;
      const grow = box.animate(
        [{ width: '0px' }, { width: `${String(width)}px` }],
        { duration: 500, easing },
      );
      const release = (): void => {
        inner.style.width = '';
        inner.style.height = '';
        inner.style.flexShrink = '';
        box.style.clipPath = '';
      };
      grow.addEventListener('finish', release);
      grow.addEventListener('cancel', release);
      animations.push(grow);
      if (dialog instanceof HTMLElement && gateSize.current.width > 0) {
        animations.push(
          dialog.animate(
            [
              {
                width: `${String(gateSize.current.width)}px`,
                height: `${String(gateSize.current.height)}px`,
              },
              {
                width: `${String(dialog.offsetWidth)}px`,
                height: `${String(dialog.offsetHeight)}px`,
              },
            ],
            { duration: 500, easing },
          ),
        );
      }
    }
    // The section's content needs no motion of its own: the widening box
    // reveals it at its final size, and the welcome picture is already
    // drawn (`preloadOnboardingWelcomeScene`), so nothing fades in.
    return (): void => {
      for (const animation of animations) animation.cancel();
    };
  }, [blocked, closingPanel]);

  // Back to the gate: the same moves reversed. The moves hold their end
  // until the section is gone and the dialog has its narrow width, so
  // nothing jumps back for a frame.
  useLayoutEffect(() => {
    const box = panelBox.current;
    const inner = box?.firstElementChild;
    const dialog = tray.current?.closest('[role="dialog"]');
    if (
      !closingPanel ||
      !box ||
      !(inner instanceof HTMLElement) ||
      !(dialog instanceof HTMLElement)
    )
      return;
    if (prefersReducedMotion()) {
      setClosingPanel(false);
      return;
    }
    const { width, height } = box.getBoundingClientRect();
    const from = dialog.offsetWidth;
    // The gate's dialog is `sm`: 24rem.
    const narrow =
      gateSize.current.width ||
      24 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    const easing = drawerEasing(box);
    inner.style.width = `${String(width)}px`;
    inner.style.height = `${String(height)}px`;
    inner.style.flexShrink = '0';
    box.style.clipPath = LEFT_EDGE_CLIP;
    const timing = { duration: 500, easing, fill: 'forwards' } as const;
    const fold = box.animate(
      [{ width: `${String(width)}px` }, { width: '0px' }],
      timing,
    );
    const animations = [
      fold,
      dialog.animate(
        [{ width: `${String(from)}px` }, { width: `${String(narrow)}px` }],
        timing,
      ),
      inner.animate(
        [
          { opacity: 1, translate: '0 0' },
          { opacity: 0, translate: '24px 0', offset: 0.6 },
          { opacity: 0, translate: '24px 0' },
        ],
        timing,
      ),
    ];
    fold.addEventListener('finish', () => setClosingPanel(false));
    return (): void => {
      for (const animation of animations) animation.cancel();
      inner.style.width = '';
      inner.style.height = '';
      inner.style.flexShrink = '';
      box.style.clipPath = '';
    };
  }, [closingPanel]);

  const primary = gate !== null ? gate.primary : step.parts.primary;
  // The opening step has nothing to fill in, so Enter alone starts the flow,
  // and its button shows the key.
  const enterRuns = gate === null && step.parts.intro === true;
  const actionButton = primary ? (
    <Button
      variant={primary.quiet === true ? 'secondary' : 'primary'}
      size="lg"
      shortcut={enterRuns ? formatShortcut('dialog-confirm') : undefined}
      disabled={primary.disabled}
      onClick={primary.run}
      data-testid="onboarding-primary-action"
    >
      <CtaLabel label={primary.label} labels={ctaLabels} />
    </Button>
  ) : (
    step.parts.action
  );
  const backButton =
    !blocked && step.back ? (
      <Button
        // `ghost` hovers to the secondary fill, this section's own color.
        variant="ghost"
        size="lg"
        onClick={step.back.run}
        data-testid="onboarding-back"
      >
        {step.back.label}
      </Button>
    ) : undefined;
  const stepPanel = (
    <StepPanel
      motionKey={step.key}
      direction={direction}
      back={backButton}
      dots={
        step.parts.intro === true ? undefined : (
          <StepDots count={step.count} current={blocked ? null : step.index} />
        )
      }
      underlay={step.parts.intro === true}
      hint={step.parts.hint}
      field={step.parts.field}
      action={actionButton}
      bleed={step.parts.bleed}
    >
      {step.parts.content}
    </StepPanel>
  );
  // The section as it last was, for the way back to the gate.
  if (!blocked) lastPanel.current = stepPanel;

  const onKeyDown = (event: KeyboardEvent): void => {
    // ⌘↵ runs the screen's action from anywhere in the dialog.
    if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey) &&
      primary &&
      primary.disabled !== true
    ) {
      event.preventDefault();
      primary.run();
      return;
    }
  };

  // Keys reach the dialog itself as well as its contents (it holds focus
  // when it opens), so they are read on the document, from inside the dialog
  // only. The latest handler is read on each key.
  const keyHandler = useRef(onKeyDown);
  keyHandler.current = onKeyDown;
  useEffect(() => {
    const listen = (event: KeyboardEvent): void => {
      const dialog = tray.current?.closest('[role="dialog"]');
      if (
        dialog &&
        event.target instanceof Node &&
        dialog.contains(event.target)
      )
        keyHandler.current(event);
    };
    document.addEventListener('keydown', listen);
    return (): void => document.removeEventListener('keydown', listen);
  }, []);

  // On the opening step Enter alone starts the flow from the dialog's own
  // surface, or from nowhere after a click outside it. On a focused link,
  // switch, button or field Enter keeps its own job (`ENTER_KEEPS_ITS_JOB`),
  // so reaching Terms to read it, or a sharing switch to flip it, never
  // records the agreement; on the main button that job is the same press.
  // It is read first (capture), and the key's own job is cancelled.
  const enterRef = useRef(primary);
  enterRef.current = primary;
  useEffect(() => {
    if (!enterRuns) return undefined;
    const listen = (event: KeyboardEvent): void => {
      const action = enterRef.current;
      if (
        event.key !== 'Enter' ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.repeat ||
        !action ||
        action.disabled === true ||
        (event.target instanceof Element &&
          event.target.closest(ENTER_KEEPS_ITS_JOB) !== null)
      )
        return;
      // Enter from anywhere on the page, but not from another dialog open
      // over this one (a palette's field keeps its own Enter).
      const other =
        event.target instanceof Element
          ? event.target.closest('[role="dialog"]')
          : null;
      if (other !== null && other !== tray.current?.closest('[role="dialog"]'))
        return;
      event.preventDefault();
      event.stopPropagation();
      action.run();
    };
    document.addEventListener('keydown', listen, { capture: true });
    return (): void =>
      document.removeEventListener('keydown', listen, { capture: true });
  }, [enterRuns]);

  return (
    <DialogModal
      header="content"
      titleId={titleId}
      // Escape goes back a step: the dialog cannot be dismissed, so it has no
      // other job here. It goes through the shared overlay stack, so a menu
      // open inside the dialog closes first; a field keeps its own Escape.
      onClose={(): void => {
        const focused = document.activeElement;
        if (
          focused instanceof HTMLInputElement ||
          focused instanceof HTMLTextAreaElement
        )
          return;
        if (gate === null) step.back?.run();
      }}
      closeOnBackdrop={false}
      closeOnEscape={gate === null && step.back !== undefined}
      containment={containment}
      maxWidth={blocked && !closingPanel ? 'sm' : '3xl'}
      fillWindow={fills}
      height={fills ? '100%' : '35rem'}
      maxHeight="100%"
      scrollableBody={false}
      inset="flush"
      trapFocus
      initialFocus="dialog"
      // The app behind first run is blurred: onboarding is the one thing to
      // read. A deliberate exception to the app's no-blur rule (design
      // review 2026-11-19).
      backdrop="blur"
      dataTestId="split-step-onboarding"
    >
      {/* The dialog is a tray with 4px around its sections, so the left one
          is a card set into it. In dark mode the tray is the secondary fill
          under the lighter quaternary card; in light mode both are white, so
          the tray takes the page's grey and the card keeps the app's card
          shadow. Every line of text inside wraps "pretty". */}
      <div
        ref={tray}
        className={`relative flex min-h-0 flex-1 bg-base text-pretty [.dark_&]:bg-secondary ${fills ? 'px-1 pb-1 pt-10' : 'p-1'}`}
      >
        {fills && (
          // Filling the window, the top 40px is the window's own: its
          // buttons sit there, and it moves the window.
          <div
            aria-hidden
            className="electron-drag absolute inset-x-0 top-0 h-10"
          />
        )}
        <div
          className={`relative flex min-w-0 flex-1 flex-col rounded-xl bg-quaternary shadow-sm ${HAIRLINE_INSET_RING_CLASS} ring-line-secondary [.dark_&]:shadow-none`}
        >
          {gate !== null ? (
            // Scrolls like a step does, so in a short window at a large UI
            // scale its Install, Check again and Browse stay reachable.
            <OverlayScrollArea
              className="flex-1"
              contentClassName="relative flex min-h-full flex-col px-8 pt-8"
            >
              <OnboardingGitGate
                mark={gate.mark}
                stateKey={gate.stateKey}
                title={gate.title}
                description={gate.description}
                footer={gate.footer}
                footerKey={gate.footerKey}
                titleId={titleId}
                actions={actionButton}
              />
            </OverlayScrollArea>
          ) : (
            // 32px at the top, bottom and left, 64px at the right, so the
            // title stops well short of the section beside the card. It
            // scrolls when it outgrows the card (a short window at a large
            // UI scale), so the terms and their links stay reachable.
            <OverlayScrollArea
              className="flex-1"
              contentClassName="relative flex min-h-full flex-col py-8 pl-8 pr-16"
            >
              {step.mark}
              <div
                key={step.key}
                data-direction={direction}
                className={`flex max-w-91 flex-col gap-2 pt-8 [&_h1]:text-pretty ${STEP_ENTER_CLASS}`}
              >
                <Heading id={titleId} level={1} variant="display">
                  {step.privateTitle === true ? (
                    <span className={REPLAY_MASK_CLASS}>{step.title}</span>
                  ) : (
                    step.title
                  )}
                </Heading>
                {step.subtitle !== undefined && (
                  <p className="text-s fg-tertiary">{step.subtitle}</p>
                )}
                {step.description !== '' && (
                  <p className="pt-1 text-s fg-secondary text-pretty">
                    {step.description}
                  </p>
                )}
                {step.detail !== undefined && (
                  <div className="pt-4">{step.detail}</div>
                )}
              </div>
              {step.foot !== undefined && (
                <div className="mt-auto">{step.foot}</div>
              )}
            </OverlayScrollArea>
          )}
          {cardArt}
        </div>
        {(!blocked || closingPanel) && (
          <div
            ref={panelBox}
            inert={blocked ? true : undefined}
            aria-hidden={blocked ? true : undefined}
            className="relative flex h-full w-1/2 shrink-0 justify-end"
          >
            {blocked ? lastPanel.current : stepPanel}
          </div>
        )}
        {/* The dialog's edge, drawn again over the full-bleed fills. Not over
            the welcome step's picture: its inner highlight read as a hairline
            inset along the window where it meets the dialog's edge. */}
        {!enterRuns && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 rounded-2xl shadow-xl"
          />
        )}
      </div>
    </DialogModal>
  );
}
