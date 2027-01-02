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

export const ARCHIVED_LIST_CONTAINER_CLASS_NAME = '@container/archived-list';

export const ARCHIVED_ROW_ACTIONS_VISIBLE_WIDE =
  '@min-[36rem]/archived-list:pointer-events-auto @min-[36rem]/archived-list:opacity-100';

export interface ArchivedOverviewRowProps {
  state: ArchivedContainerState;
  title: string;
  titleTooltip?: string;
  stateTooltip: ReactNode;
  stateTooltipTestId?: string;
  stateTestId?: string;
  busy?: boolean;
  trailing?: ReactNode;
  observedCostLabel?: string;
  date: string;
  dateTooltip?: string;
  onOpen?: () => void;
  openTestId?: string;
  actions: ReactNode;
  testId?: string;
}

export interface OverviewListRowProps {
  leading: ReactNode;
  title: string;
  titleTooltip?: string;
  trailing?: ReactNode;
  date: string;
  dateTooltip?: string;
  onOpen?: () => void;
  openTestId?: string;
  actions: ReactNode;
  testId?: string;
  state?: string;
  busy?: boolean;
  description?: ReactNode;
}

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
