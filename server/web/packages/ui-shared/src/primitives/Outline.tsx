'use client';

import { useId, type JSX, type ReactNode } from 'react';
import { DataTableCell } from './DataTable';
import { DisclosureChevron, DisclosureToggle } from './Disclosure';

export interface OutlineIndentProps {
  readonly depth: number;
  readonly absoluteDepth: number;
  readonly cappedLabel: (absoluteDepth: number) => string;
}

export function OutlineIndent({
  depth,
  absoluteDepth,
  cappedLabel,
}: OutlineIndentProps): JSX.Element | null {
  if (depth === 0) return null;
  const isCapped = depth > 4;
  return (
    <span
      className="flex shrink-0 items-center justify-end pr-1 text-3xs tabular-nums fg-tertiary"
      style={{ width: Math.min(depth, 4) * 16 }}
      aria-label={isCapped ? cappedLabel(absoluteDepth) : undefined}
    >
      {isCapped ? absoluteDepth : null}
    </span>
  );
}

export interface OutlineRowToggleProps {
  readonly open: boolean;
  readonly label: string;
  readonly titleId: string;
  readonly dataTestId?: string;
  readonly onToggle: () => void;
}

export function OutlineRowToggle({
  open,
  label,
  titleId,
  dataTestId,
  onToggle,
}: OutlineRowToggleProps): JSX.Element {
  const labelId = useId();
  return (
    <DisclosureToggle
      variant="tree"
      open={open}
      aria-labelledby={`${labelId} ${titleId}`}
      data-testid={dataTestId}
      onClick={(event): void => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <DisclosureChevron
        direction={open ? 'down' : 'right'}
        size="sm"
        animated
      />
      <span id={labelId} className="sr-only">
        {label}
      </span>
    </DisclosureToggle>
  );
}

export function OutlineRowToggleSpacer(): JSX.Element {
  return <span className="w-4 shrink-0" />;
}

export function OutlineTaskCell({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <DataTableCell overflow="truncate" tone="primary">
      <span className="flex min-w-0 items-center gap-1.5">{children}</span>
    </DataTableCell>
  );
}

export interface OutlineColumnStep<T extends string> {
  readonly minWidth: number;
  readonly columns: T;
}

export function outlineColumnSet<T extends string>(
  width: number,
  steps: readonly OutlineColumnStep<T>[],
  narrowest: T,
): T {
  return steps.find((step) => step.minWidth <= width)?.columns ?? narrowest;
}
