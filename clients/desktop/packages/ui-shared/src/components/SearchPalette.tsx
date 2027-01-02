import type { JSX, ReactNode } from 'react';
import { SegmentedControl } from '../primitives/SegmentedControl';

export interface SearchPaletteScope<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly dataTestId?: string;
  readonly unavailable?: boolean;
  readonly tooltip?: string;
}

export interface SearchPaletteLayoutProps<T extends string> {
  readonly field: ReactNode;
  readonly children: ReactNode;
  readonly scopes: readonly SearchPaletteScope<T>[];
  readonly scope: T;
  readonly onScopeChange: (next: T) => void;
  readonly scopeLabel: string;
  readonly resultsTestId?: string;
  readonly scopesTestId?: string;
}

export function SearchPaletteLayout<T extends string>({
  field,
  children,
  scopes,
  scope,
  onScopeChange,
  scopeLabel,
  resultsTestId,
  scopesTestId,
}: SearchPaletteLayoutProps<T>): JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 border-b">{field}</div>
      <div
        className="flex h-96 min-h-0 shrink flex-col overscroll-contain"
        data-testid={resultsTestId}
      >
        {children}
      </div>
      <div className="shrink-0 border-t p-2">
        <SegmentedControl
          value={scope}
          options={scopes}
          onChange={onScopeChange}
          label={scopeLabel}
          semantics="tabs"
          width="fill"
          dataTestId={scopesTestId}
        />
      </div>
    </div>
  );
}

export function SearchPaletteRowContext({
  children,
  'data-testid': testId,
}: {
  readonly children: ReactNode;
  readonly 'data-testid'?: string;
}): JSX.Element {
  return (
    <span data-testid={testId} className="min-w-0 max-w-60 truncate">
      {children}
    </span>
  );
}
