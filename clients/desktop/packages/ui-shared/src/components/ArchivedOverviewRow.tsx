'use client';

import { Tooltip } from '../primitives/Tooltip';
import { ListRow, ListRowStatic } from '../primitives/ListRow';
import { useId, type JSX, type ReactNode } from 'react';
import { ArchivedStateIcon } from '../icons/ArchivedStateIcon';
import { LoadingSpinner } from '../primitives/LoadingSpinner';
import { HoverCard } from '../primitives/HoverCard';
import {
  getArchivedContainerStateLabel,
  type ArchivedContainerState,
} from '../lib/archived-state';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

/**
 * Container-query root for an "Archived and deleted" list. Rows inside it
 * keep their ⋯ menu always visible once the list is at least 36rem wide and
 * fall back to hover/focus reveal (always visible on touch) below that.
 */
export const ARCHIVED_LIST_CONTAINER_CLASS_NAME = '@container/archived-list';

// Literal class strings on purpose: Tailwind's scanner only sees classes it
// can read verbatim from source, so these must not be built from a template.
export const ARCHIVED_ROW_ACTIONS_VISIBLE_WIDE =
  '@min-[36rem]/archived-list:pointer-events-auto @min-[36rem]/archived-list:opacity-100';

export interface ArchivedOverviewRowProps {
  state: ArchivedContainerState;
  title: string;
  /** Native tooltip on the title; defaults to the title itself. */
  titleTooltip?: string;
  /** Rich tooltip content for the state icon (label plus retention rule). */
  stateTooltip: ReactNode;
  stateTooltipTestId?: string;
  stateTestId?: string;
  /** A lifecycle request is in flight: a spinner stands in for the icon. */
  busy?: boolean;
  /** Host-specific indicators rendered between the title and the date. */
  trailing?: ReactNode;
  /**
   * The entry's sealed observed cost, already formatted by a host that has
   * cost (this row imports no cost code). Absent shows nothing.
   */
  observedCostLabel?: string;
  date: string;
  dateTooltip?: string;
  /** When set, the row body is a button that opens the item. */
  onOpen?: () => void;
  openTestId?: string;
  /** The row's action controls, usually `ArchivedRowActionsMenu`. */
  actions: ReactNode;
  testId?: string;
}

export interface OverviewListRowProps {
  /** The row's leading glyph, before the title. */
  leading: ReactNode;
  title: string;
  /** Native tooltip on the title; defaults to the title itself. */
  titleTooltip?: string;
  /** Indicators rendered between the title and the date. */
  trailing?: ReactNode;
  date: string;
  dateTooltip?: string;
  /** When set, the row body is a button that opens the item. */
  onOpen?: () => void;
  openTestId?: string;
  /** The row's action controls, in the absolutely positioned trailing slot. */
  actions: ReactNode;
  testId?: string;
  /** Mirrored to `data-state` on the row. */
  state?: string;
  busy?: boolean;
  /**
   * Read to screen readers as the open button's description, for detail a
   * pointer gets from a hover tooltip.
   */
  description?: ReactNode;
}

/**
 * One row of an overview list: leading glyph, truncated title, optional
 * indicators, a date, and the row's actions, which keep their own room so the
 * date never moves.
 */
export function OverviewListRow({
  leading,
  title,
  titleTooltip,
  trailing,
  date,
  dateTooltip,
  onOpen,
  openTestId,
  actions,
  testId,
  state,
  busy = false,
  description,
}: OverviewListRowProps): JSX.Element {
  const descriptionId = useId();
  const described =
    onOpen !== undefined &&
    description !== undefined &&
    description !== null &&
    description !== false;
  const label = (
    <Tooltip
      label={titleTooltip ?? title}
      clamp
      replayBlock
      disabled={!(titleTooltip ?? title)}
      className="min-w-0 max-w-full flex-1"
      allowShrink
    >
      <span
        tabIndex={onOpen ? undefined : 0}
        className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate text-xs fg-primary/75`}
      >
        {title}
      </span>
    </Tooltip>
  );
  const facts = (
    <span className="flex items-center gap-2">
      {trailing}
      <Tooltip
        replayBlock
        label={dateTooltip}
        clamp={false}
        disabled={!dateTooltip}
        className="min-w-0 max-w-full"
      >
        <span
          tabIndex={onOpen ? undefined : 0}
          className="shrink-0 text-2xs tabular-nums fg-secondary"
        >
          {date}
        </span>
      </Tooltip>
    </span>
  );
  const frame = {
    'data-testid': testId,
    'data-state': state,
    'aria-busy': busy || undefined,
  };
  return (
    <>
      {onOpen ? (
        <ListRow
          rowProps={frame}
          data-testid={openTestId}
          onClick={onOpen}
          aria-describedby={described ? descriptionId : undefined}
          icon={leading}
          trailing={facts}
          actions={actions}
          actionsReveal={false}
        >
          {label}
        </ListRow>
      ) : (
        <ListRowStatic
          {...frame}
          icon={leading}
          trailing={facts}
          actions={actions}
          actionsReveal={false}
        >
          {label}
        </ListRowStatic>
      )}
      {described ? (
        <span id={descriptionId} hidden>
          {description}
        </span>
      ) : null}
    </>
  );
}

/**
 * One retained item in an "Archived and deleted" overview, shared by the
 * desktop and web surfaces: state icon with its retention tooltip, truncated
 * title, optional host indicators, the state date, and the action slot, on
 * the {@link OverviewListRow} shell.
 */
export function ArchivedOverviewRow({
  state,
  title,
  titleTooltip,
  stateTooltip,
  stateTooltipTestId,
  stateTestId,
  busy = false,
  trailing,
  observedCostLabel,
  date,
  dateTooltip,
  onOpen,
  openTestId,
  actions,
  testId,
}: ArchivedOverviewRowProps): JSX.Element {
  const stateLabel = getArchivedContainerStateLabel(state);
  return (
    <OverviewListRow
      leading={
        busy ? (
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            <LoadingSpinner tone="secondary" decorative />
          </span>
        ) : (
          <HoverCard
            dataTestId={stateTooltipTestId}
            surfaceClassName="min-w-55 max-w-80"
            surfacePadding="card"
            content={stateTooltip}
          >
            <span
              data-testid={stateTestId}
              data-state={state}
              aria-label={stateLabel}
              role="img"
              className="flex shrink-0 items-center"
            >
              <ArchivedStateIcon state={state} />
            </span>
          </HoverCard>
        )
      }
      title={title}
      titleTooltip={titleTooltip}
      trailing={
        <>
          {observedCostLabel !== undefined ? (
            <span
              data-testid="archived-overview-row-cost"
              className="shrink-0 text-2xs tabular-nums fg-secondary"
            >
              <span className="sr-only">Observed cost </span>
              {observedCostLabel}
            </span>
          ) : null}
          {trailing}
        </>
      }
      date={date}
      dateTooltip={dateTooltip}
      onOpen={onOpen}
      openTestId={openTestId}
      actions={actions}
      testId={testId}
      state={state}
      busy={busy}
      description={busy ? undefined : stateTooltip}
    />
  );
}
