'use client';

import type { JSX } from 'react';
import { cometTone, type SpinnerTone } from './spinner-tone';
import { CometSpinner } from './CometSpinner';

interface LoadingSpinnerProps {
  className?: string;
  tone?: SpinnerTone;
  quiet?: boolean;
  sizePx?: number;
  dataTestId?: string;
  decorative?: boolean;
}

const DEFAULT_SIZE_PX = 10;

export function LoadingSpinner({
  className = '',
  tone = 'inherit',
  quiet = false,
  sizePx,
  dataTestId,
  decorative = false,
}: LoadingSpinnerProps): JSX.Element {
  return (
    <CometSpinner
      className={className}
      tone={cometTone(tone)}
      quiet={quiet}
      sizePx={sizePx ?? DEFAULT_SIZE_PX}
      ariaLabel={decorative ? undefined : 'Loading'}
      dataTestId={dataTestId}
    />
  );
}
