import type { JSX, ReactNode } from 'react';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import styles from './auth-focus-stage.module.css';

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

export function AuthFocusBody({
  children,
  centered = false,
}: {
  readonly children: ReactNode;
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
