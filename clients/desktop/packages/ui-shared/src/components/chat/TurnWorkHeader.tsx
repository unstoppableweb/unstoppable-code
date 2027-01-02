import { STEP_ROW_TYPOGRAPHY_CLASS } from '../../primitives/control-button-shared';
import { Tooltip } from '../../primitives/Tooltip';

import {
  createContext,
  forwardRef,
  useContext,
  useState,
  type JSX,
  type MouseEventHandler,
  type ReactNode,
} from 'react';
import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';
import { STEP_ROW_DETAIL_INK_CLASS, StepRow } from './StepRow';
import {
  TURN_WAITING_LABEL,
  isTurnTimerPaused,
  useTurnElapsedSecond,
} from '../TurnTimer';
import type { TurnCompletionStatus } from './turn-completion-status';

export interface TurnWorkHeaderProps {
  startedAt?: number;
  keepInitialStart?: boolean;
  finishedAt?: number | null;
  pausedAt?: number | null;
  resumedAt?: number | null;
  accumulatedPausedDurationMs?: number;
  waitingForUser?: boolean;
  elapsedMs?: number;
  live?: boolean;
  completionStatus?: TurnCompletionStatus;
  expandable?: boolean;
  isOpen?: boolean;
  onToggle?: MouseEventHandler<HTMLButtonElement>;
  ariaLabel?: string | ((visibleLabel: string) => string);
  title?: string;
  detail?: ReactNode;
  outcome?: ReactNode;
  stepCount?: number;
  pinned?: boolean;
  trailing?: ReactNode;
  dataTestId?: string;
  starting?: boolean;
  setup?: TurnStartingSetup;
}

export interface TurnStartingSetup {
  projectName?: string;
  startedAtMs: number;
}

export const TURN_STARTING_LABEL = 'Working';

export const TURN_SETUP_LABEL_PREFIX = "Setting up this chat's copy of ";

export const TURN_SETUP_FALLBACK_PROJECT_NAME = 'the project';

export type TurnStartingStatus =
  | ({ kind: 'setup' } & TurnStartingSetup)
  | { kind: 'starting' }
  | null;

function StartingLabel({ setup }: { setup?: TurnStartingSetup }): JSX.Element {
  return setup ? (
    <>
      {TURN_SETUP_LABEL_PREFIX}
      <span className={REPLAY_MASK_CLASS}>
        {setup.projectName ?? TURN_SETUP_FALLBACK_PROJECT_NAME}
      </span>
    </>
  ) : (
    <>{TURN_STARTING_LABEL}</>
  );
}

const AnnouncedByTranscript = createContext(false);

export function TurnStartingAnnouncement({
  status,
  children,
}: {
  status: TurnStartingStatus;
  children: ReactNode;
}): JSX.Element {
  return (
    <AnnouncedByTranscript.Provider value={status !== null}>
      {status && (
        <span className="sr-only" role="status" aria-live="polite">
          <StartingLabel setup={status.kind === 'setup' ? status : undefined} />
        </span>
      )}
      {children}
    </AnnouncedByTranscript.Provider>
  );
}

export function resolveTurnStartingStatus({
  starting,
  worktreeSetupPhase,
  worktreeCreatedAt,
  fallbackStartedAtMs,
  projectName,
  nowMs,
}: {
  starting: boolean;
  worktreeSetupPhase?: string | null;
  worktreeCreatedAt?: string | number | null;
  fallbackStartedAtMs?: number;
  projectName?: string | null;
  nowMs: number;
}): TurnStartingStatus {
  if (!starting) return null;
  if (worktreeSetupPhase !== 'git-pending') return { kind: 'starting' };
  const createdAtMs =
    typeof worktreeCreatedAt === 'number'
      ? worktreeCreatedAt
      : typeof worktreeCreatedAt === 'string'
        ? Date.parse(worktreeCreatedAt)
        : Number.NaN;
  const origin = Number.isFinite(createdAtMs)
    ? createdAtMs
    : (fallbackStartedAtMs ?? nowMs);
  const name = projectName?.trim();
  return {
    kind: 'setup',
    ...(name ? { projectName: name } : {}),
    startedAtMs: Math.min(origin, nowMs),
  };
}

export function isStartingTurnOutput(kind: string, data: unknown): boolean {
  if (kind === 'tool_use' && typeof data === 'object' && data !== null) {
    const toolName =
      'toolName' in data && typeof data.toolName === 'string'
        ? data.toolName
        : 'name' in data
          ? data.name
          : undefined;
    if (toolName === 'EnterPlanMode') return false;
  }
  if (
    kind === 'image' ||
    kind === 'tool_use' ||
    kind === 'agent' ||
    kind === 'delegated_agent_call' ||
    kind === 'codex_agent' ||
    kind === 'workflow'
  )
    return true;
  if (kind !== 'text' && kind !== 'thinking') return false;
  const text =
    typeof data === 'string'
      ? data
      : typeof data === 'object' && data !== null && 'text' in data
        ? data.text
        : undefined;
  return typeof text === 'string' && text.trim().length > 0;
}

export function turnHeaderStartedAt(
  startedAt: number | undefined,
  submittedAt: number | undefined,
): number | undefined {
  return startedAt !== undefined && submittedAt !== undefined && submittedAt > 0
    ? submittedAt
    : startedAt;
}

export function formatWorkDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0)
    return remaining > 0 ? `${minutes}m ${remaining}s` : `${minutes}m`;
  return `${remaining}s`;
}

function workingTime(seconds: number | null): string {
  return seconds !== null && seconds > 0
    ? ` for ${formatWorkDuration(seconds)}`
    : '';
}

function headerLabel(
  state: 'setup' | 'starting' | 'live' | 'paused' | 'done',
  completionStatus: TurnWorkHeaderProps['completionStatus'],
  seconds: number | null,
): string {
  if (state === 'setup' || state === 'starting') return TURN_STARTING_LABEL;
  if (state === 'live') return TURN_STARTING_LABEL + workingTime(seconds);
  const time = seconds === null ? '' : formatWorkDuration(seconds);
  if (state === 'paused')
    return seconds === null
      ? TURN_WAITING_LABEL
      : `${TURN_WAITING_LABEL} · ${time}`;
  if (completionStatus === 'failed')
    return time ? `Failed after ${time}` : 'Failed';
  if (completionStatus === 'cancelled')
    return time ? `Stopped after ${time}` : 'Stopped';
  if (completionStatus === 'interrupted')
    return time ? `Interrupted after ${time}` : 'Interrupted';
  return time ? `Worked for ${time}` : 'Worked';
}

export const TurnWorkHeader = forwardRef<
  HTMLButtonElement,
  TurnWorkHeaderProps
>(function TurnWorkHeader(
  {
    startedAt,
    keepInitialStart = true,
    finishedAt,
    pausedAt,
    resumedAt,
    accumulatedPausedDurationMs,
    waitingForUser,
    elapsedMs,
    live,
    completionStatus = 'complete',
    expandable = false,
    isOpen = false,
    onToggle,
    ariaLabel,
    title,
    detail,
    outcome,
    stepCount,
    trailing,
    pinned = false,
    dataTestId,
    starting = false,
    setup,
  },
  ref,
): JSX.Element {
  const announced = useContext(AnnouncedByTranscript);
  const inSetup = starting && setup !== undefined;
  const running =
    !inSetup && finishedAt == null && (live ?? elapsedMs === undefined);
  const [submittedAt] = useState(keepInitialStart ? startedAt : undefined);
  const paused =
    running &&
    isTurnTimerPaused({ finishedAt, pausedAt, resumedAt, waitingForUser });
  const tickingSecond = useTurnElapsedSecond(
    inSetup
      ? { startedAt: setup.startedAtMs, live: true }
      : {
          startedAt: running
            ? turnHeaderStartedAt(startedAt, submittedAt)
            : startedAt,
          finishedAt,
          pausedAt,
          resumedAt,
          accumulatedPausedDurationMs,
          waitingForUser: running && waitingForUser === true,
          live: running && !paused,
        },
  );
  const seconds =
    elapsedMs !== undefined && !inSetup
      ? Math.max(0, Math.floor(elapsedMs / 1000))
      : tickingSecond;
  const state = inSetup
    ? 'setup'
    : starting
      ? 'starting'
      : paused
        ? 'paused'
        : running
          ? 'live'
          : 'done';
  const label = headerLabel(state, completionStatus, seconds);
  const completed = state === 'done' && completionStatus === 'complete';
  const foldable = !starting && expandable;
  return (
    <div
      className={`px-3 pt-2${pinned ? '' : ' pb-1'}${foldable ? ' relative' : ''}`}
      data-testid={dataTestId}
      data-turn-header={state}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 border-b pb-1">
        <span
          className="flex min-h-8 min-w-0 items-center pointer-coarse:min-h-11"
          data-turn-header-slot=""
        >
          <StepRow
            ref={ref}
            label={
              <Tooltip
                replayBlock
                label={title}
                clamp={false}
                disabled={!title}
              >
                <span
                  className={completed ? 'font-normal fg-primary' : undefined}
                  tabIndex={!foldable && title ? 0 : undefined}
                  data-turn-step-count={stepCount}
                >
                  {starting ? (
                    <>
                      <span
                        role={announced ? undefined : 'status'}
                        aria-live={announced ? undefined : 'polite'}
                        aria-hidden={announced || undefined}
                      >
                        <StartingLabel setup={setup} />
                      </span>
                      {inSetup ? (
                        <span aria-hidden="true" data-turn-setup-clock="">
                          {` · ${formatWorkDuration(seconds ?? 0)}`}
                        </span>
                      ) : (
                        <span aria-hidden="true">{workingTime(seconds)}</span>
                      )}
                    </>
                  ) : (
                    label
                  )}
                </span>
              </Tooltip>
            }
            detail={detail}
            expandable={foldable}
            stretched={foldable}
            isOpen={isOpen}
            onToggle={onToggle}
            revealScope="turn"
            ariaLabel={
              typeof ariaLabel === 'function' ? ariaLabel(label) : ariaLabel
            }
            chevronAtRest
          />
        </span>
        {outcome != null ? (
          <span
            className={`relative ${foldable ? 'pl-1 ' : '-ml-1 '}flex min-w-0 flex-wrap items-center gap-1 ${STEP_ROW_TYPOGRAPHY_CLASS} ${STEP_ROW_DETAIL_INK_CLASS} [&_[data-turn-separator]]:px-1`}
            data-turn-work-header-outcome=""
          >
            {outcome}
          </span>
        ) : null}
        {trailing != null ? (
          <span
            className="relative ml-auto flex flex-shrink-0 items-center gap-0.5"
            data-testid="turn-work-header-actions"
          >
            {trailing}
          </span>
        ) : null}
      </div>
    </div>
  );
});
