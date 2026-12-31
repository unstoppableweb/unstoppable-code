'use client';

import type { ComponentPropsWithoutRef, JSX } from 'react';
import { useContinuousMotion } from './continuous-motion';

export function ContinuousMotionSpan(
  props: ComponentPropsWithoutRef<'span'>,
): JSX.Element {
  const motionRef = useContinuousMotion<HTMLSpanElement>();
  return <span {...props} ref={motionRef} />;
}
