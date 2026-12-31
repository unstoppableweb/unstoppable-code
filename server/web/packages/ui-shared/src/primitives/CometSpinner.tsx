'use client';

import { useContinuousMotion } from '../lib/continuous-motion';
import type { CSSProperties, JSX } from 'react';
import { spinnerClassName, type SpinnerTone } from './spinner-tone';

interface CometSpinnerProps {
  className?: string;
  tone?: SpinnerTone;
  quiet?: boolean;
  sizePx?: number;
  ariaLabel?: string;
  dataTestId?: string;
}

export function CometSpinner({
  className = '',
  tone = 'inherit',
  quiet = false,
  sizePx = 12,
  ariaLabel,
  dataTestId,
}: CometSpinnerProps): JSX.Element {
  const motionRef = useContinuousMotion<HTMLSpanElement>();
  const style: CSSProperties & Record<'--canopy-comet-stroke', string> = {
    width: sizePx,
    height: sizePx,
    '--canopy-comet-stroke': `max(1.5px, ${sizePx * 0.12}px)`,
  };
  return (
    <span
      ref={motionRef}
      className={`relative inline-block shrink-0 ${spinnerClassName(tone, quiet)} ${className}`}
      style={style}
      {...(ariaLabel === undefined
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': ariaLabel })}
      data-spinner="comet"
      data-testid={dataTestId}
    >
      <span className="absolute inset-0 animate-comet-spin motion-reduce:animate-none">
        <span className="canopy-comet-tail" />
        <span className="canopy-comet-head" />
      </span>
    </span>
  );
}
