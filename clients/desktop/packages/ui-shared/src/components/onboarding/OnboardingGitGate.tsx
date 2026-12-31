// The Git gate: the one thing on the screen, so the dialog is a narrow card
// holding one centred message. No brand mark: Git's own mark leads, at the
// size of an agent's hero mark.
//
// The mark says where Git stands (`GitMark`):
// - idle: Git is missing.
// - busy: the app is looking again (Check again), or Apple's installer is
//   open. A ring turns around the mark.
// - problem: the installer did not open. An amber dot sits on the mark.
// Once Git is in there is no screen for it: the dialog widens and opens its
// second section (see `SplitStepOnboardingDialog`), and the steps begin.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Heading } from '../../primitives/Heading';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { GitIcon } from '../../icons/AppIcons';

export type GitMark = 'idle' | 'busy' | 'problem';

/**
 * The ring around the mark while the app works: a track and a turning arc.
 * It is always there, and fades and grows in from 90% when work starts, and
 * goes the same way when it stops, so it never pops. The arc rests while
 * the ring is away.
 */
function TurningRing({ shown }: { readonly shown: boolean }): JSX.Element {
  return (
    <span
      aria-hidden
      className={`pointer-events-none absolute -inset-1.5 transition-[opacity,scale] duration-300 ease-drawer ${
        shown ? 'opacity-100' : 'opacity-0 motion-safe:scale-90'
      }`}
    >
      <svg viewBox="0 0 76 76" fill="none" className="size-full">
        <circle
          cx="38"
          cy="38"
          r="37"
          stroke="currentColor"
          strokeWidth={2}
          className="[color:var(--bg-muted)]"
        />
      </svg>
      <svg
        viewBox="0 0 76 76"
        fill="none"
        className="absolute inset-0 size-full animate-spin fg-primary motion-reduce:animate-none"
        style={{ animationPlayState: shown ? 'running' : 'paused' }}
      >
        <circle
          cx="38"
          cy="38"
          r="37"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray="58 175"
        />
      </svg>
    </span>
  );
}

/**
 * What was shown a moment ago, for the moment it fades out: when `key`
 * changes, the value it had is kept as `leaving` for `ms`, so the old words
 * can go while the new ones come, instead of changing in one frame.
 */
function useLeaving<T>(
  key: string,
  value: T,
  ms: number,
): { readonly key: string; readonly value: T } | null {
  const [shown, setShown] = useState({ key, value });
  const [leaving, setLeaving] = useState<{
    readonly key: string;
    readonly value: T;
  } | null>(null);
  if (shown.key !== key) {
    setLeaving(shown);
    setShown({ key, value });
  }
  useEffect(() => {
    if (leaving === null) return;
    const timer = window.setTimeout(() => setLeaving(null), ms);
    return (): void => window.clearTimeout(timer);
  }, [leaving, ms]);
  return leaving;
}

/** New words: they rise 6px and fade in, a beat after the old ones go. */
const ENTER_CLASS =
  'transition-[opacity,translate] duration-300 ease-drawer starting:opacity-0 motion-safe:starting:translate-y-1.5';
/** Old words: they fade out in place, quicker than the new ones come in. */
const LEAVE_CLASS =
  'pointer-events-none absolute inset-x-0 top-0 opacity-0 transition-opacity duration-150 ease-drawer starting:opacity-100';

export interface OnboardingGitGateProps {
  readonly mark: GitMark;
  /** Changes with the state, so its words arrive anew. */
  readonly stateKey: string;
  /** The dialog's label. */
  readonly titleId: string;
  readonly title: string;
  readonly description: string;
  /** The gate's main button, centred under the message. */
  readonly actions: ReactNode;
  /** A quiet second action, near the card's foot (Check again, Cancel). */
  readonly footer: ReactNode;
  /**
   * Changes when the foot alone changes within a state (Check again, its
   * check running, Browse), so it crossfades as a state's words do.
   */
  readonly footerKey?: string;
}

export function OnboardingGitGate({
  mark,
  stateKey,
  titleId,
  title,
  description,
  actions,
  footer,
  footerKey,
}: OnboardingGitGateProps): JSX.Element {
  const leavingCopy = useLeaving(stateKey, { title, description }, 160);
  const footKey =
    footerKey === undefined ? stateKey : `${stateKey}/${footerKey}`;
  const leavingFooter = useLeaving(footKey, footer, 160);
  // The main button stays in its place when a state has none (Installing),
  // and fades and shrinks a little there, so it goes rather than vanishes;
  // it comes back the same way.
  const lastActions = useRef<ReactNode>(actions);
  if (actions !== null && actions !== undefined) lastActions.current = actions;
  const hasActions = actions !== null && actions !== undefined;
  // The words above the button can take more lines or fewer, which moves
  // it: it glides to its new place rather than jumping (a FLIP on its top).
  const actionsBox = useRef<HTMLDivElement>(null);
  const actionsTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const box = actionsBox.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const before = actionsTop.current;
    actionsTop.current = top;
    if (
      before === null ||
      Math.abs(before - top) < 0.5 ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    const easing =
      getComputedStyle(box).getPropertyValue('--ease-drawer').trim() ||
      'ease-out';
    const glide = box.animate(
      [{ translate: `0 ${String(before - top)}px` }, { translate: '0 0' }],
      { duration: 300, easing },
    );
    return (): void => glide.cancel();
  }, [stateKey]);
  return (
    <div
      role="group"
      aria-label="Git"
      data-git={stateKey}
      data-testid="onboarding-git-gate"
      className="flex flex-1 flex-col"
    >
      <div className="flex flex-1 flex-col items-center justify-center text-center">
        <span className="relative flex size-16 shrink-0 items-center justify-center rounded-full bg-subtle fg-primary">
          <TurningRing shown={mark === 'busy'} />
          <GitIcon size="2xl" aria-hidden="true" />
          {mark === 'problem' && (
            <span
              role="img"
              aria-label="Needs attention"
              className="absolute bottom-0.5 right-0.5 block size-3.5 rounded-full bg-fg-warning transition-[opacity,scale] duration-200 ease-drawer starting:opacity-0 motion-safe:starting:scale-50"
            />
          )}
        </span>
        {/* One height for every state's words and buttons, so the mark stays
          still while they change. Keyed inside, so each state's words
          arrive the way a step's do. The buttons sit under the words,
          centred. */}
        <div className="h-52 w-full pt-6">
          <div className="relative flex flex-col items-center gap-2 [&_h1]:text-pretty">
            {/* The words. Keyed, so a state's arrive anew: the title first,
                its line 40ms after, both a beat behind the old words, which
                fade out over them. */}
            <div
              key={stateKey}
              aria-live="polite"
              className="flex flex-col items-center gap-2"
            >
              <div className={`${ENTER_CLASS} delay-60`}>
                <Heading id={titleId} level={1} variant="display">
                  {title}
                </Heading>
              </div>
              {/* A failed setup's description is the installer's own
                  message, which can hold paths and command output: kept
                  out of session replay. */}
              <p
                className={`max-w-80 pt-1 text-s fg-secondary text-pretty ${REPLAY_BLOCK_CLASS} ${ENTER_CLASS} delay-100`}
              >
                {description}
              </p>
            </div>
            {leavingCopy !== null && (
              <div
                key={`leaving-${leavingCopy.key}`}
                aria-hidden
                className={`flex flex-col items-center gap-2 ${LEAVE_CLASS}`}
              >
                <Heading level={2} variant="display">
                  {leavingCopy.value.title}
                </Heading>
                <p
                  className={`max-w-80 pt-1 text-s fg-secondary text-pretty ${REPLAY_BLOCK_CLASS}`}
                >
                  {leavingCopy.value.description}
                </p>
              </div>
            )}
            <div
              ref={actionsBox}
              data-onboarding-actions
              inert={hasActions ? undefined : true}
              className={`flex items-center justify-center gap-2 pt-6 transition-[opacity,scale] ease-drawer ${
                hasActions
                  ? 'duration-300 delay-100'
                  : 'opacity-0 duration-200 motion-safe:scale-95'
              }`}
            >
              {hasActions ? actions : lastActions.current}
            </div>
          </div>
        </div>
      </div>
      {/* 32px above the card's bottom edge, centred. Its height is held
        when there is nothing to show, so the message never moves. */}
      <div className="relative flex h-17 shrink-0 items-end justify-center pb-7">
        {/* Crossfades as the words do. */}
        <div key={footKey} className={`${ENTER_CLASS} delay-100`}>
          {footer}
        </div>
        {leavingFooter !== null && (
          <div
            key={`leaving-${leavingFooter.key}`}
            aria-hidden
            inert
            className="pointer-events-none absolute inset-x-0 bottom-7 flex justify-center opacity-0 transition-opacity duration-150 ease-drawer starting:opacity-100"
          >
            {leavingFooter.value}
          </div>
        )}
      </div>
    </div>
  );
}
