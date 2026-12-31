'use client';

import type { JSX } from 'react';
import { cometTone, type SpinnerTone } from './spinner-tone';
import { CometSpinner } from './CometSpinner';

interface ThinkingSpinnerProps {
  className?: string;
  tone?: SpinnerTone;
  quiet?: boolean;
  sizePx?: number;
}

const DEFAULT_SIZE_PX = 10;

export function ThinkingSpinner({
  className = '',
  tone = 'inherit',
  quiet = false,
  sizePx,
}: ThinkingSpinnerProps): JSX.Element {
  return (
    <CometSpinner
      className={className}
      tone={cometTone(tone)}
      quiet={quiet}
      sizePx={sizePx ?? DEFAULT_SIZE_PX}
      ariaLabel="Thinking"
    />
  );
}
