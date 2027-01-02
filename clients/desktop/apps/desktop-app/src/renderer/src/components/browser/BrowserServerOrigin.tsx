import { type JSX, type ReactNode } from 'react';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

interface BrowserServerOriginProps {
  title: string;
  masked: boolean;
  className?: string;
  children: ReactNode;
}

export function BrowserServerOrigin({
  title,
  masked,
  className,
  children,
}: BrowserServerOriginProps): JSX.Element {
  const classes = [className, masked ? POSTHOG_REPLAY_MASK_CLASS : undefined]
    .filter(Boolean)
    .join(' ');
  return (
    <span
      className={classes === '' ? undefined : classes}
      title={masked ? undefined : title}
    >
      {children}
    </span>
  );
}
