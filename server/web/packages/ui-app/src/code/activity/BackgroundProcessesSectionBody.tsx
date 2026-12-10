'use client';

import {
  ActivityCardGroup,
  ActivityCardItem,
  ActivityCardShowMore,
  ActivityCardStopAction,
  CompositeListRow,
  StatusGlyph,
  useInActivityCard,
} from '@canopy/ui-shared/components';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { useRef, useState, type FocusEvent, type JSX } from 'react';
import type { BackgroundTaskStopRequest } from '@canopy/app-core';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { Stack, AnsiOutput, Disclosure } from '@canopy/ui-shared/components';
import { Button } from '@canopy/ui-shared/components';
import {
  backgroundProcessStatusBadgeTone,
  isTerminalBackgroundProcessStatus as isTerminalStatus,
  runStatusGlyphState,
} from '@canopy/ui-shared/lib';
import { useBackgroundTaskStop, useCapabilities } from '@canopy/app-state';
import { WorkflowIcon } from '@canopy/ui-shared/icons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { TaskStopAction } from './TaskStopAction';
import { Surface } from '@canopy/ui-shared/components';

export interface BackgroundProcessesSectionBodyProps {
  readonly tasks: readonly BackgroundTask[];
  /** Where a task's Stop is sent; absent, or null for a task, means no Stop. */
  readonly stopTarget?: (
    task: BackgroundTask,
  ) => BackgroundTaskStopRequest | null;
  readonly onStopError?: (error: unknown) => void;
  readonly onOpenDetail: (task: BackgroundTask) => void;
}

/** Names what a background task's Stop ends; the card and its detail share it. */
export function backgroundTaskStopAccessibleLabel(
  kind: BackgroundTask['kind'],
): string {
  switch (kind) {
    case 'agent':
      return 'Stop agent';
    case 'workflow':
      return 'Stop workflow';
    case 'bash':
      return 'Stop shell command';
    case 'task':
      return 'Stop task';
  }
}

function RowStop({
  task,
  stopTarget,
  onStopError,
}: {
  readonly task: BackgroundTask;
  readonly stopTarget: (
    task: BackgroundTask,
  ) => BackgroundTaskStopRequest | null;
  readonly onStopError?: (error: unknown) => void;
}): JSX.Element | null {
  const target = stopTarget(task);
  if (!target) return null;
  return (
    <span className="shrink-0">
      <TaskStopAction
        target={target}
        live={!isTerminalStatus(task.status)}
        accessibleLabel={backgroundTaskStopAccessibleLabel(task.kind)}
        dataTestId="activity-bg-stop"
        onError={onStopError}
      />
    </span>
  );
}

/**
 * Rows a list shows at first, and how many more each Show more reveals: a
 * paired task's 1,000 tasks would otherwise build every row in one renderer
 * task (CAN-8994).
 */
const INITIAL_ROWS = 50;
const REVEAL_STEP = 100;
const countFormat = new Intl.NumberFormat();

/**
 * A list's window, plus its focused row when a live re-sort moved it past
 * the window, so focus isn't dropped and the window doesn't grow.
 */
function windowRows(
  list: readonly BackgroundTask[],
  limit: number,
  focusedId: string | null,
): readonly BackgroundTask[] {
  return list.filter((task, index) => index < limit || task.id === focusedId);
}

function ShowMoreRows({
  group,
  remaining,
  onReveal,
}: {
  readonly group: 'active' | 'stopped';
  readonly remaining: number;
  readonly onReveal: () => void;
}): JSX.Element | null {
  if (remaining <= 0) return null;
  const moreCount = Math.min(REVEAL_STEP, remaining);
  const noun = moreCount === 1 ? 'process' : 'processes';
  return (
    <div className="flex flex-col items-start">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="activity-bg-show-more"
        data-group={group}
        aria-label={`Show ${countFormat.format(moreCount)} more ${group} ${noun}`}
        onClick={onReveal}
      >
        <span className="flex flex-col items-start">
          <span>Show {countFormat.format(moreCount)} more</span>
          <span className="text-2xs fg-tertiary">
            {countFormat.format(remaining)} not shown
          </span>
        </span>
      </Button>
    </div>
  );
}

export function BackgroundProcessesSectionBody(
  props: BackgroundProcessesSectionBodyProps,
): JSX.Element | null {
  return useInActivityCard() ? (
    <BackgroundProcessesCardBody {...props} />
  ) : (
    <BackgroundProcessesStackBody {...props} />
  );
}

/** The Activity card's Stop: the same stop request as the panel's chip. */
function CardTaskStop({
  task,
  target,
  onStopError,
}: {
  readonly task: BackgroundTask;
  readonly target: BackgroundTaskStopRequest;
  readonly onStopError?: (error: unknown) => void;
}): JSX.Element | null {
  const capabilities = useCapabilities();
  const live = !isTerminalStatus(task.status);
  const { stopping, stop } = useBackgroundTaskStop(target, live);
  if (capabilities.backgroundTaskStop !== true || !live) return null;
  return (
    <ActivityCardStopAction
      label={backgroundTaskStopAccessibleLabel(task.kind)}
      disabled={stopping}
      testId="activity-bg-stop"
      onClick={(): void => {
        if (stopping) return;
        void stop().catch((error: unknown) => onStopError?.(error));
      }}
    />
  );
}

function CardShowMore({
  remaining,
  onReveal,
}: {
  readonly remaining: number;
  readonly onReveal: () => void;
}): JSX.Element | null {
  if (remaining <= 0) return null;
  return (
    <ActivityCardShowMore testId="activity-bg-show-more" onClick={onReveal}>
      Show more
    </ActivityCardShowMore>
  );
}

/**
 * The Activity card's form: one row per process, its status glyph on the
 * left and Stop on the right, stopped ones under a `Stopped` label. A row
 * opens the process's detail. Lists page like the panel's, 50 at a time.
 */
function BackgroundProcessesCardBody({
  tasks,
  stopTarget,
  onStopError,
  onOpenDetail,
}: BackgroundProcessesSectionBodyProps): JSX.Element | null {
  const [activeLimit, setActiveLimit] = useState(INITIAL_ROWS);
  const [stoppedLimit, setStoppedLimit] = useState(INITIAL_ROWS);
  const sorted = [...tasks].sort(
    (left, right) => right.updatedAt - left.updatedAt,
  );
  const active = sorted.filter((task) => !isTerminalStatus(task.status));
  const stopped = sorted.filter((task) => isTerminalStatus(task.status));
  if (active.length + stopped.length === 0) return null;
  const row = (task: BackgroundTask): JSX.Element => {
    const glyph = runStatusGlyphState(
      task.status === 'stopped' ? 'cancelled' : task.status,
    );
    const target =
      stopTarget !== undefined && task.canStop ? stopTarget(task) : null;
    return (
      <ActivityCardItem
        key={task.id}
        testId="activity-bg-item"
        icon={glyph === null ? undefined : <StatusGlyph state={glyph} />}
        // Titles fall back to the command or prompt, so replay blocks them.
        label={<span className={REPLAY_BLOCK_CLASS}>{task.title}</span>}
        onClick={(): void => onOpenDetail(task)}
        actions={
          target === null ? undefined : (
            <CardTaskStop
              task={task}
              target={target}
              onStopError={onStopError}
            />
          )
        }
      />
    );
  };
  return (
    <div className="flex flex-col" data-testid="activity-bg-body">
      {active.slice(0, activeLimit).map(row)}
      <CardShowMore
        remaining={active.length - activeLimit}
        onReveal={(): void => setActiveLimit((limit) => limit + REVEAL_STEP)}
      />
      {stopped.length > 0 && <ActivityCardGroup>Stopped</ActivityCardGroup>}
      {stopped.slice(0, stoppedLimit).map(row)}
      <CardShowMore
        remaining={stopped.length - stoppedLimit}
        onReveal={(): void => setStoppedLimit((limit) => limit + REVEAL_STEP)}
      />
    </div>
  );
}

function BackgroundProcessesStackBody({
  tasks,
  stopTarget,
  onStopError,
  onOpenDetail,
}: BackgroundProcessesSectionBodyProps): JSX.Element | null {
  const [stoppedExpanded, setStoppedExpanded] = useState(false);
  const [activeLimit, setActiveLimit] = useState(INITIAL_ROWS);
  const [stoppedLimit, setStoppedLimit] = useState(INITIAL_ROWS);
  // A reveal hands focus to its first new row, as Changed files does, so
  // the last one, which removes its control, drops no keyboard user.
  const revealedRef = useRef<{ group: string; index: number } | null>(null);
  const focusIfRevealed =
    (group: string, index: number) =>
    (row: HTMLElement | null): void => {
      const revealed = revealedRef.current;
      if (row === null || revealed?.group !== group) return;
      if (revealed.index !== index) return;
      revealedRef.current = null;
      row.focus();
    };
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const trackFocus = (
    id: string,
  ): {
    onFocus: () => void;
    onBlur: (event: FocusEvent<HTMLElement>) => void;
  } => ({
    onFocus: (): void => setFocusedId(id),
    onBlur: (event: FocusEvent<HTMLElement>): void => {
      const next = event.relatedTarget;
      if (!(next instanceof Node && event.currentTarget.contains(next)))
        setFocusedId(null);
    },
  });
  const sortedProcesses = [...tasks].sort(
    (left, right) => right.updatedAt - left.updatedAt,
  );
  const activeProcesses = sortedProcesses.filter(
    (process) => !isTerminalStatus(process.status),
  );
  const stoppedProcesses = sortedProcesses.filter((process) =>
    isTerminalStatus(process.status),
  );
  const totalCount = activeProcesses.length + stoppedProcesses.length;
  const activeShown = windowRows(activeProcesses, activeLimit, focusedId);
  const stoppedShown = windowRows(stoppedProcesses, stoppedLimit, focusedId);

  if (totalCount === 0) {
    return null;
  }

  return (
    <Stack gap="inline" data-testid="activity-bg-body">
      {/* Active processes */}
      {activeShown.map((process, index) => (
        <Surface
          ref={focusIfRevealed('active', index)}
          {...trackFocus(process.id)}
          variant="subtle"
          interactive
          padding="compact"
          className="cursor-pointer"
          key={process.id}
          as={CompositeListRow}
          onClick={(): void => onOpenDetail(process)}
          data-testid="activity-bg-item"
        >
          <div className="flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {process.kind === 'workflow' && (
                    <span className="flex-shrink-0 fg-special">
                      <WorkflowIcon />
                    </span>
                  )}
                  <span className="text-xs font-medium fg-secondary">
                    {process.kind}
                  </span>
                  <Badge
                    tone={backgroundProcessStatusBadgeTone(process.status)}
                  >
                    {process.status}
                  </Badge>
                </div>
                {/* Descriptions fall back to the command or prompt, and
                  summaries quote agent output, so replay blocks them. */}
                <div
                  className={`${REPLAY_BLOCK_CLASS} pt-1 truncate text-xs font-medium fg-primary/80`}
                >
                  {process.title}
                </div>
                {process.lastDescription &&
                  process.lastDescription !== process.title && (
                    <div
                      className={`${REPLAY_BLOCK_CLASS} pt-1 truncate text-xs fg-secondary`}
                    >
                      {process.lastDescription}
                    </div>
                  )}
                {process.summary && (
                  <div
                    className={`${REPLAY_BLOCK_CLASS} pt-1 truncate text-xs fg-secondary`}
                  >
                    {process.summary}
                  </div>
                )}
              </div>

              {stopTarget && process.canStop && (
                <RowStop
                  task={process}
                  stopTarget={stopTarget}
                  onStopError={onStopError}
                />
              )}
            </div>

            {process.kind !== 'workflow' && (
              <AnsiOutput lines={process.outputLines} className="max-h-44" />
            )}
          </div>
        </Surface>
      ))}
      <ShowMoreRows
        group="active"
        remaining={activeProcesses.length - activeShown.length}
        onReveal={(): void => {
          revealedRef.current = { group: 'active', index: activeLimit };
          setActiveLimit((limit) => limit + REVEAL_STEP);
        }}
      />

      {/* Stopped processes (collapsible) */}
      {stoppedProcesses.length > 0 && (
        <div className="pt-1">
          <Disclosure
            label={`Stopped (${stoppedProcesses.length})`}
            open={stoppedExpanded}
            onOpenChange={setStoppedExpanded}
            dataTestId="activity-bg-stopped"
            toggleTestId="activity-bg-stopped-toggle"
          >
            <div className="flex flex-col gap-1.5">
              {stoppedShown.map((process, index) => (
                <Surface
                  ref={focusIfRevealed('stopped', index)}
                  {...trackFocus(process.id)}
                  variant="subtle"
                  interactive
                  className="cursor-pointer overflow-hidden"
                  key={process.id}
                  as={CompositeListRow}
                  onClick={(): void => onOpenDetail(process)}
                  data-testid="activity-bg-item"
                >
                  <div className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-medium fg-secondary/60">
                        {process.kind}
                      </span>
                      <Badge
                        tone={backgroundProcessStatusBadgeTone(process.status)}
                        muted
                      >
                        {process.status}
                      </Badge>
                    </div>
                    <div
                      className={`${REPLAY_BLOCK_CLASS} pt-1 truncate text-xs fg-secondary`}
                    >
                      {process.title}
                    </div>
                    {process.summary && (
                      <div
                        className={`${REPLAY_BLOCK_CLASS} mt-0.5 truncate text-xs fg-secondary/60`}
                      >
                        {process.summary}
                      </div>
                    )}
                  </div>
                </Surface>
              ))}
              <ShowMoreRows
                group="stopped"
                remaining={stoppedProcesses.length - stoppedShown.length}
                onReveal={(): void => {
                  revealedRef.current = {
                    group: 'stopped',
                    index: stoppedLimit,
                  };
                  setStoppedLimit((limit) => limit + REVEAL_STEP);
                }}
              />
            </div>
          </Disclosure>
        </div>
      )}
    </Stack>
  );
}
