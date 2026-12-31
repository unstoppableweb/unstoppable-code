import type { JSX, ReactNode } from 'react';
import { CheckIcon } from '../icons/AppIcons';

export interface ReadyStatusLineProps {
  readonly children: ReactNode;
  readonly 'data-testid'?: string;
}

export function ReadyStatusLine({
  children,
  'data-testid': dataTestId,
}: ReadyStatusLineProps): JSX.Element {
  return (
    <span data-testid={dataTestId} className="flex items-start gap-1">
      <CheckIcon aria-hidden size={12} className="mt-0.5 shrink-0 fg-success" />
      <span>{children}</span>
    </span>
  );
}
