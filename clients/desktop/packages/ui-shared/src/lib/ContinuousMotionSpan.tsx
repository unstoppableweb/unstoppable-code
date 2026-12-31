'use client';

import type { ComponentPropsWithoutRef, JSX } from 'react';
import { useContinuousMotion } from './continuous-motion';

/**
 * A span whose looping animation, its own or a descendant's, pauses while
 * it is offscreen, its window is hidden, or motion is reduced
 * (docs/design/motion.md). It is its own client component so the pure marks
 * that use it (`Dot`, `ProgressBar`) still render from a server component.
 */
export function ContinuousMotionSpan(
  props: ComponentPropsWithoutRef<'span'>,
): JSX.Element {
  const motionRef = useContinuousMotion<HTMLSpanElement>();
  return <span {...props} ref={motionRef} />;
}
