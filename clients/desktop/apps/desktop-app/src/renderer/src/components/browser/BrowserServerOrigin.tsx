import { type JSX, type ReactNode } from 'react';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

interface BrowserServerOriginProps {
  /** The full origin, URL or realm, shown on hover unless masked. */
  title: string;
  /**
   * Masks the text in session replay and drops the hover title, which the
   * mask doesn't cover. A paired computer's preview tab sets it.
   */
  masked: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Text that names the page's server (its host, origin or sign-in realm) in a
 * browser notice or dialog. Every such text goes through here, so a preview
 * tab can't show its paired computer's server to session replay.
 */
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
