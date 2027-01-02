import type { JSX, ReactNode } from 'react';

export function HoverCardIconSlot({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  return (
    <span
      className="inline-flex h-4.5 w-4 shrink-0 items-center justify-center fg-tertiary"
      aria-hidden="true"
    >
      {children}
    </span>
  );
}
