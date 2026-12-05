import type { JSX, ReactNode } from 'react';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import styles from './auth-focus-stage.module.css';

/**
 * The marketing login screen's stage (Daniil, 2026-12-02): one 360px column
 * centred on the viewport, under a header with the logo alone, with no
 * footer, no aside and no theme switch. Every login step renders its title
 * and body here.
 */
export function AuthFocusStage({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div className={styles.stage}>
      <div className={styles.column}>{children}</div>
    </div>
  );
}

/**
 * A step's title alone, left-aligned, in the changelog's title style: the
 * design system's display Heading at 36/44, weight 400 (24/28 on phones).
 * No eyebrow or tagline (Daniil, 2026-12-02).
 */
export function AuthFocusTitle({
  children,
}: {
  readonly children: string;
}): JSX.Element {
  return (
    <div className={styles.title}>
      <Heading level={1} variant="display">
        {children}
      </Heading>
    </div>
  );
}

/** A step's body: notices, provider buttons and the form, 24 apart. */
export function AuthFocusBody({
  children,
  centered = false,
}: {
  readonly children: ReactNode;
  /** One line and its action, as the SSO host's states. */
  readonly centered?: boolean;
}): JSX.Element {
  return (
    <div
      className={centered ? `${styles.body} ${styles.message}` : styles.body}
    >
      {children}
    </div>
  );
}
