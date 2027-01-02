import type { JSX, ReactNode } from 'react';

interface AttentionDotProps {
  children: ReactNode;
  label: string;
  testId: string;
}

export function AttentionDot({
  children,
  label,
  testId,
}: AttentionDotProps): JSX.Element {
  return (
    <span className="relative">
      {children}
      <span
        role="img"
        aria-label={label}
        data-testid={testId}
        className="absolute -right-2 -top-1 h-1.5 w-1.5 rounded-full bg-destructive"
      />
    </span>
  );
}
