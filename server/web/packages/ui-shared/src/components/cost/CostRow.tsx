import { useId, type JSX } from 'react';
import { ListRow, ListRowStatic } from '../../primitives/ListRow';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { ArchivedStateIcon } from '../../icons/ArchivedStateIcon';
import { ThinkingSpinner } from '../../primitives/ThinkingSpinner';
import { CostSplitBar } from './CostSplitBar';
import type { CostSegment } from './cost-format';

export interface CostRowProps {
  readonly name: string;
  readonly maskName?: boolean;
  readonly archived?: boolean;
  readonly running?: boolean;
  readonly startedLabel?: string;
  readonly amountLabel: string;
  readonly segments: readonly CostSegment[];
  readonly scale: number;
  readonly density?: 'card' | 'panel';
  readonly selected?: boolean;
  readonly onOpen?: () => void;
  readonly muted?: boolean;
  readonly testId?: string;
}

function CostRowMarker({
  archived,
  running,
  labelId,
}: {
  readonly archived: boolean;
  readonly running: boolean;
  readonly labelId: string;
}): JSX.Element | null {
  if (archived) {
    return (
      <span className="inline-flex shrink-0 items-center">
        <ArchivedStateIcon state="archived" size="sm" />
        <span id={labelId} className="sr-only">
          Archived
        </span>
      </span>
    );
  }
  if (running) {
    return (
      <span className="inline-flex shrink-0 items-center">
        <span aria-hidden="true">
          <ThinkingSpinner sizePx={12} tone="accent" />
        </span>
        <span id={labelId} className="sr-only">
          Running
        </span>
      </span>
    );
  }
  return null;
}

interface CostRowPartIds {
  readonly name: string;
  readonly state: string;
  readonly amount: string;
}

function CostRowLabel({
  name,
  archived,
  running,
  startedLabel,
  amountLabel,
  density,
  muted,
  maskName,
  ids,
}: Required<
  Pick<
    CostRowProps,
    | 'name'
    | 'archived'
    | 'running'
    | 'amountLabel'
    | 'density'
    | 'muted'
    | 'maskName'
  >
> &
  Pick<CostRowProps, 'startedLabel'> & {
    readonly ids: CostRowPartIds;
  }): JSX.Element {
  const marker = (
    <CostRowMarker archived={archived} running={running} labelId={ids.state} />
  );
  const start =
    startedLabel !== undefined && density === 'panel' ? (
      <span className="shrink-0 fg-tertiary">{startedLabel}</span>
    ) : null;

  return (
    <span className="flex w-full min-w-0 items-center gap-1.5 text-xs">
      <span
        id={ids.name}
        {...(maskName ? {} : { title: name })}
        className={`${maskName ? `${REPLAY_MASK_CLASS} ` : ''}min-w-0 truncate ${muted ? 'fg-secondary' : 'fg-primary'}`}
      >
        {name}
      </span>
      {marker}
      {start}
      <span
        id={ids.amount}
        className="ml-auto shrink-0 pl-2 tabular-nums fg-secondary"
      >
        {amountLabel}
      </span>
    </span>
  );
}

export function CostRow({
  name,
  archived = false,
  running = false,
  startedLabel,
  amountLabel,
  segments,
  scale,
  density = 'panel',
  selected = false,
  onOpen,
  muted = false,
  maskName = false,
  testId,
}: CostRowProps): JSX.Element {
  const idPrefix = useId();
  const ids: CostRowPartIds = {
    name: `${idPrefix}-name`,
    state: `${idPrefix}-state`,
    amount: `${idPrefix}-amount`,
  };
  const activeState = archived ? 'archived' : running ? 'running' : null;
  const accessibleName = activeState
    ? `${name}, ${activeState}, ${amountLabel}`
    : `${name}, ${amountLabel}`;
  const naming = maskName
    ? {
        'aria-labelledby': [
          ids.name,
          ...(activeState ? [ids.state] : []),
          ids.amount,
        ].join(' '),
      }
    : { 'aria-label': accessibleName };
  const label = (
    <CostRowLabel
      name={name}
      archived={archived}
      running={running}
      startedLabel={startedLabel}
      amountLabel={amountLabel}
      density={density}
      muted={muted}
      maskName={maskName}
      ids={ids}
    />
  );
  const bar = (
    <span className={`block ${density === 'card' ? 'pt-1' : 'pt-1.5 pb-0.5'}`}>
      <CostSplitBar
        segments={segments}
        label={maskName ? 'Cost' : `${name} cost`}
        scale={scale}
      />
    </span>
  );

  if (onOpen !== undefined) {
    return (
      <ListRow
        onClick={onOpen}
        {...naming}
        aria-current={selected ? 'true' : undefined}
        data-testid={testId}
        selected={selected}
        description={bar}
      >
        {label}
      </ListRow>
    );
  }

  return (
    <ListRowStatic
      aria-current={selected ? 'true' : undefined}
      data-testid={testId}
      selected={selected}
      description={bar}
    >
      {label}
    </ListRowStatic>
  );
}
