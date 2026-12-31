'use client';

import type { JSX, ReactNode } from 'react';
import { useContinuousMotion } from '../lib/continuous-motion';

export function RunningGlyph({
  running,
  children,
}: {
  readonly running: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  const motionRef = useContinuousMotion<HTMLSpanElement>(running);
  return (
    <span
      ref={motionRef}
      className={`inline-flex${running ? ' animate-glyph-spin motion-reduce:animate-none' : ''}`}
      data-running={running ? '' : undefined}
    >
      {children}
    </span>
  );
}
