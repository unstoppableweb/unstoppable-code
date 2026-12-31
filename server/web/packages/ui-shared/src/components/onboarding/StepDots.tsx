import { useEffect, useRef, type JSX } from 'react';
import { drawerEasing, prefersReducedMotion } from './motion';

const STEP_DOT_PITCH = 16;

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

export function StepDots({
  count,
  current,
}: {
  readonly count: number;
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
