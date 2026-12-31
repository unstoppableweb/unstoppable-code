import type { JSX, RefObject } from 'react';
import { PageSearchField } from './PageSearchRow';

export interface MarketplaceSearchFieldProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onEscapeEmpty?: () => void;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly ariaLabel: string;
  readonly clearAriaLabel: string;
  readonly testId: string;
  readonly clearTestId: string;
  readonly className?: string;
}

export function MarketplaceSearchField({
  value,
  onChange,
  onEscapeEmpty,
  inputRef,
  ariaLabel,
  clearAriaLabel,
  testId,
  clearTestId,
  className = '',
}: MarketplaceSearchFieldProps): JSX.Element {
  return (
    <PageSearchField
      ref={inputRef}
      value={value}
      onValueChange={onChange}
      onEscapeEmpty={onEscapeEmpty}
      aria-label={ariaLabel}
      placeholder={ariaLabel}
      clearLabel={clearAriaLabel}
      data-testid={testId}
      clearTestId={clearTestId}
      className={className}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown') return;
        const firstEntry = document.querySelector<HTMLButtonElement>(
          '[data-marketplace-entry="true"]',
        );
        if (firstEntry) {
          event.preventDefault();
          firstEntry.focus();
        }
      }}
    />
  );
}
