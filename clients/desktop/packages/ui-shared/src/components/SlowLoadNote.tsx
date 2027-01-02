'use client';

import type { JSX, ReactNode } from 'react';

export interface SlowLoadNoteProps {
  readonly children: ReactNode;
  readonly show: boolean;
  readonly className?: string;
}

export function SlowLoadNote({
  children,
  show,
  className = '',
}: SlowLoadNoteProps): JSX.Element {
  return (
    <p
      role="status"
      aria-live="polite"
      data-testid="slow-load-note"
      data-visible={show ? 'true' : 'false'}
      className={`text-pretty text-xs fg-tertiary ${className}`}
    >
      {show ? children : null}
    </p>
  );
}
