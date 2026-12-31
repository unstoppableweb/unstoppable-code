import type { JSX } from 'react';
import { LoadingSpinner } from './LoadingSpinner';

export interface CenteredLoadingSpinnerProps {
  readonly className?: string;
  readonly spacing?: 'section';
}

export function CenteredLoadingSpinner({
  className = '',
  spacing,
}: CenteredLoadingSpinnerProps): JSX.Element {
  return (
    <div
      role="status"
      data-testid="centered-loading-spinner"
      className={`flex min-h-full flex-1 items-center justify-center ${spacing === 'section' ? 'py-12' : ''} ${className}`}
    >
      <span className="sr-only">Loading</span>
      <LoadingSpinner tone="secondary" sizePx={14} decorative />
    </div>
  );
}
