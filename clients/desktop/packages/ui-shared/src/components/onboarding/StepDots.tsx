import { useEffect, useRef, type JSX } from 'react';
import { drawerEasing, prefersReducedMotion } from './motion';

/** A 4px dot and the 12px between two. */
const STEP_DOT_PITCH = 16;

/** One 4px dot, drawn as a circle as `ProgressDots` draws its own. */
function StepDot({ ink }: { readonly ink: string }): JSX.Element {
  return (
    <svg
      width={4}
      height={4}
      viewBox="0 0 4 4"
      aria-hidden="true"
      className={`shrink-0 ${ink}`}
    >
      <circle cx={2} cy={2} r={2} fill="currentColor" />
    </svg>
  );
}

/**
 * Where the person is in first run: one 4px dot a step. The current one is
 * the primary ink; finished steps are the faintest text ink and the steps
 * ahead are that at half strength. Moving between steps, the current dot is
 * one dot of its own that slides to its new place (300ms, `ease-drawer`)
 * and stretches toward where it is going, longest half-way. Under reduced
 * motion it moves at once.
 */
export function StepDots({
  count,
  current,
}: {
  readonly count: number;
  /** The current step, from 0; `null` before the steps start. */
  readonly current: number | null;
}): JSX.Element {
  const dotRef = useRef<HTMLSpanElement | null>(null);
  const shown = useRef(current);
  useEffect(() => {
    const was = shown.current;
    shown.current = current;
    const dot = dotRef.current;
    if (
      !dot ||
      was === null ||
      current === null ||
      was === current ||
      prefersReducedMotion()
    )
      return;
    dot.style.transformOrigin = current > was ? 'left center' : 'right center';
    dot.animate(
      [{ scale: '1 1' }, { scale: '3 1', offset: 0.45 }, { scale: '1 1' }],
      { duration: 300, easing: drawerEasing(dot) },
    );
  }, [current]);
  return (
    <div
      role="img"
      aria-label={
        current === null
          ? `${String(count)} steps`
          : `Step ${String(current + 1)} of ${String(count)}`
      }
      className="relative flex items-center gap-3"
      data-testid="onboarding-step-dots"
    >
      {Array.from({ length: count }, (_, at) => (
        <StepDot
          key={at}
          ink={
            current !== null && at < current
              ? 'fg-quaternary'
              : 'fg-quaternary opacity-50'
          }
        />
      ))}
      <span
        aria-hidden
        className={`absolute left-0 top-1/2 -mt-0.5 flex size-1 transition-[translate,opacity] duration-300 ease-drawer motion-reduce:transition-none ${
          current === null ? 'opacity-0' : ''
        }`}
        style={{ translate: `${String((current ?? 0) * STEP_DOT_PITCH)}px 0` }}
      >
        <span ref={dotRef} className="flex">
          <StepDot ink="fg-primary" />
        </span>
      </span>
    </div>
  );
}
