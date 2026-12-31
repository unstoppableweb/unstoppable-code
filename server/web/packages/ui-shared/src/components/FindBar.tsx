'use client';

import { useCallback, useEffect, type JSX, type RefObject } from 'react';
import {
  ChevronTopMediumIcon as AppCatalogChevronTopMediumIcon,
  ChevronDownMediumIcon as AppCatalogChevronDownMediumIcon,
  CloseIcon as AppCatalogCloseIcon,
} from '../icons/AppIcons';
import { Button } from '../primitives/Button';
import { SearchField } from '../primitives/SearchField';

export interface FindBarProps {
  query: string;
  onQueryChange: (query: string) => void;
  currentIndex: number;
  totalCount: number;
  onNext: () => void;
  onPrevious: () => void;
  onClose?: () => void;
  autoFocus?: boolean;
  className?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  label?: string;
  placeholder?: string;
}

export function FindBar({
  query,
  onQueryChange,
  currentIndex,
  totalCount,
  onNext,
  onPrevious,
  onClose,
  autoFocus = false,
  className = '',
  inputRef,
  label = 'Search',
  placeholder = 'Search…',
}: FindBarProps): JSX.Element {
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>): void => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        onNext();
      } else if (e.key === 'Enter' && e.shiftKey) {
        e.preventDefault();
        onPrevious();
      } else if (e.key === 'Escape' && onClose) {
        e.preventDefault();
        onClose();
      }
    },
    [onNext, onPrevious, onClose],
  );

  useEffect(() => {
    if (autoFocus && inputRef?.current) {
      inputRef.current.focus();
    }
  }, [autoFocus, inputRef]);

  const hasQuery = query.length >= 2;
  const counterText = hasQuery
    ? `${totalCount === 0 ? 0 : currentIndex + 1} of ${totalCount}`
    : '';

  return (
    <div
      className={`flex items-center gap-1.5 pointer-coarse:gap-4 ${className}`}
      data-testid="content-search-bar"
    >
      <span aria-live="polite" className="sr-only">
        {hasQuery ? counterText : ''}
      </span>
      <SearchField
        ref={inputRef}
        inputType="text"
        aria-label={label}
        data-search-bar
        value={query}
        onValueChange={onQueryChange}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        autoFocus={autoFocus}
        clearOnEscape={false}
        count={
          hasQuery ? <span aria-hidden="true">{counterText}</span> : undefined
        }
        className="flex-1"
      />
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        onClick={onPrevious}
        disabled={totalCount === 0}
        aria-label="Previous match"
      >
        <AppCatalogChevronTopMediumIcon size="sm" />
      </Button>
      <Button
        variant="ghost"
        size="compact"
        iconOnly
        onClick={onNext}
        disabled={totalCount === 0}
        aria-label="Next match"
      >
        <AppCatalogChevronDownMediumIcon size="sm" />
      </Button>
      {onClose && (
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          onClick={onClose}
          aria-label="Close search"
        >
          <AppCatalogCloseIcon size="sm" />
        </Button>
      )}
    </div>
  );
}
