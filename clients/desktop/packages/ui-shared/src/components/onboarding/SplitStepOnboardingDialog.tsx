import {
  useEffect,
  useId,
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
import {
  BUBBLE_MUTED_SURFACE_CLASS,
  BUBBLE_SPEAKER_CORNER_CLASS,
  BUBBLE_SURFACE_CLASS,
} from '../bubble-badge';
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

export interface OnboardingPrimaryAction {
  readonly label: string;
  readonly quiet?: boolean;
  readonly disabled?: boolean;
  readonly run: () => void;
}

export interface OnboardingStepParts {
  readonly content: ReactNode;
  readonly bleed?: boolean;
  readonly hint?: ReactNode;
  readonly field?: ReactNode;
  readonly primary?: OnboardingPrimaryAction;
  readonly action?: ReactNode;
  readonly intro?: boolean;
}

export interface OnboardingStepView {
  readonly key: string;
  readonly index: number;
  readonly count: number;
  readonly title: string;
  readonly privateTitle?: boolean;
  readonly subtitle?: string;
  readonly description: string;
  readonly asked?: string;
  readonly speech?: readonly ReactNode[];
  readonly mark: ReactNode;
  readonly detail?: ReactNode;
  readonly foot?: ReactNode;
  readonly parts: OnboardingStepParts;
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
  readonly gate: OnboardingGateView | null;
  readonly step: OnboardingStepView;
  readonly direction: OnboardingDirection;
  readonly ctaLabels: readonly string[];
  readonly cardArt?: ReactNode;
  readonly containment?: 'window' | 'parent';
}

const FILL_WINDOW_QUERY = '(max-width: 863px), (max-height: 655px)';

function subscribeFill(change: () => void): () => void {
  const query = window.matchMedia(FILL_WINDOW_QUERY);
  query.addEventListener('change', change);
  return (): void => query.removeEventListener('change', change);
}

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
  const [closingPanel, setClosingPanel] = useState(false);
  const [wasGate, setWasGate] = useState(blocked);
  if (wasGate !== blocked) {
    setWasGate(blocked);
    setClosingPanel(blocked);
  }
  const panelBox = useRef<HTMLDivElement>(null);
  const tray = useRef<HTMLDivElement>(null);
  const fills = useFillsWindow();
  useEffect(() => {
    void preloadOnboardingWelcomeScene();
  }, []);
  const lastPanel = useRef<ReactNode>(null);
  const gateSize = useRef({ width: 0, height: 0 });
  const wasBlocked = useRef(blocked);

  useLayoutEffect(() => {
    const opened = wasBlocked.current && !blocked;
    wasBlocked.current = blocked;
    const dialog = tray.current?.closest('[role="dialog"]');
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
    return (): void => {
      for (const animation of animations) animation.cancel();
    };
  }, [blocked, closingPanel]);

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

  const fieldFormId = useId();
  const primary = gate !== null ? gate.primary : step.parts.primary;
  const isIntro = step.parts.intro === true;
  const enterRuns = gate === null && isIntro;
  const actionButton = primary ? (
    <Button
      type="submit"
      form={fieldFormId}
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
        isIntro ? undefined : (
          <StepDots count={step.count} current={blocked ? null : step.index} />
        )
      }
      underlay={isIntro}
      hint={step.parts.hint}
      field={
        step.parts.field === undefined ? undefined : (
          <form
            id={fieldFormId}
            noValidate
            onSubmit={(event): void => event.preventDefault()}
          >
            {step.parts.field}
          </form>
        )
      }
      action={actionButton}
      bleed={step.parts.bleed}
    >
      {step.parts.content}
    </StepPanel>
  );
  if (!blocked) lastPanel.current = stepPanel;

  const onKeyDown = (event: KeyboardEvent): void => {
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
    if (
      event.key === 'Enter' &&
      event.repeat &&
      event.target instanceof HTMLInputElement
    )
      event.preventDefault();
  };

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
      backdrop="blur"
      dataTestId="split-step-onboarding"
    >
      <div
        ref={tray}
        className={`relative flex min-h-0 flex-1 bg-base text-pretty [.dark_&]:bg-secondary ${fills ? 'px-1 pb-1 pt-10' : 'p-1'}`}
      >
        {fills && (
          <div
            aria-hidden
            className="electron-drag absolute inset-x-0 top-0 h-10"
          />
        )}
        <div
          className={`relative flex min-w-0 flex-1 flex-col rounded-xl bg-quaternary shadow-sm ${HAIRLINE_INSET_RING_CLASS} ring-line-secondary [.dark_&]:shadow-none`}
        >
          {gate !== null ? (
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
            <OverlayScrollArea
              className="flex-1"
              contentClassName="relative flex min-h-full flex-col py-8 pl-8 pr-16"
            >
              {!isIntro && step.mark}
              <div
                key={step.key}
                data-direction={direction}
                className={`flex max-w-91 flex-col ${isIntro ? 'grow' : 'gap-2 pt-8'} [&_h1]:text-pretty ${STEP_ENTER_CLASS}`}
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
                {step.asked !== undefined && (
                  <div
                    className="-mr-8 flex justify-end pt-1"
                    data-testid="onboarding-asked"
                  >
                    <p
                      className={`max-w-17/20 break-words text-s fg-primary ${BUBBLE_SURFACE_CLASS}`}
                    >
                      <span className="sr-only">You: </span>
                      {step.asked}
                    </p>
                  </div>
                )}
                {step.speech !== undefined && (
                  <div
                    className="-mr-8 flex flex-col items-start gap-1 pt-1"
                    data-testid="onboarding-speech"
                  >
                    {step.speech.map((message, index) => (
                      <div
                        key={index}
                        className={`flex max-w-full flex-col gap-2 break-words text-s fg-primary ${BUBBLE_MUTED_SURFACE_CLASS} ${index === 0 ? BUBBLE_SPEAKER_CORNER_CLASS : ''}`}
                      >
                        {message}
                      </div>
                    ))}
                  </div>
                )}
                {step.detail !== undefined && (
                  <div className={isIntro ? 'my-auto py-4' : 'pt-4'}>
                    {step.detail}
                  </div>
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
