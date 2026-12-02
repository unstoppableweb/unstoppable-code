'use client';

import { useId, type JSX, type ReactNode } from 'react';
import { DataTableCell } from './DataTable';
import { DisclosureChevron, DisclosureToggle } from './Disclosure';

/** Props for the visible indentation column in an outline row. */
export interface OutlineIndentProps {
  /** Visual indentation from the visible list top. */
  readonly depth: number;
  /** Absolute depth, shown as a number once indentation is capped. */
  readonly absoluteDepth: number;
  /** Accessible label for a capped indent. */
  readonly cappedLabel: (absoluteDepth: number) => string;
}

/** Renders a capped indent marker, or nothing for the first-level row. */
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

/** Props for a row disclosure control in an outline. */
export interface OutlineRowToggleProps {
  /** Whether the row's children are shown. */
  readonly open: boolean;
  /** Visually hidden verb announced before the row title. */
  readonly label: string;
  /** Id of the row title element; the toggle is named "<label> <title>". */
  readonly titleId: string;
  readonly dataTestId?: string;
  /** Called on click; the primitive stops the click from reaching the row. */
  readonly onToggle: () => void;
}

/** Toggle for showing a row's children without activating the surrounding row. */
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

/** Keeps leaf rows aligned with rows that have a disclosure toggle. */
export function OutlineRowToggleSpacer(): JSX.Element {
  return <span className="w-4 shrink-0" />;
}

/** The primary, truncating task cell used by outline tables. */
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

/** A responsive step for selecting an outline's visible columns. */
export interface OutlineColumnStep<T extends string> {
  readonly minWidth: number;
  readonly columns: T;
}

/** Selects the first fitting step, which callers order from widest to narrowest. */
export function outlineColumnSet<T extends string>(
  width: number,
  steps: readonly OutlineColumnStep<T>[],
  narrowest: T,
): T {
  return steps.find((step) => step.minWidth <= width)?.columns ?? narrowest;
}
