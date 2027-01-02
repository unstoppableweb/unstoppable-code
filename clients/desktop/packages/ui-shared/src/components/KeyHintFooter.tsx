import type { JSX } from 'react';
import { Kbd } from '../primitives/Kbd';

export interface KeyHint {
  readonly shortcut: string | readonly string[];
  readonly label: string;
}

export interface KeyHintFooterProps {
  hints: readonly KeyHint[];
  'data-testid'?: string;
}

export function KeyHintFooter({
  hints,
  'data-testid': testId = 'key-hint-footer',
}: KeyHintFooterProps): JSX.Element {
  return (
    <div
      className="flex shrink-0 items-center gap-4 border-t px-4 py-2.5 text-xs fg-quaternary"
      data-testid={testId}
    >
      {hints.map((hint, index) => (
        <span
          key={`${hint.label}-${index}`}
          className="inline-flex items-center gap-1.5"
        >
          <Kbd shortcut={hint.shortcut} data-testid="key-hint-keys" />
          <span>{hint.label}</span>
        </span>
      ))}
    </div>
  );
}
