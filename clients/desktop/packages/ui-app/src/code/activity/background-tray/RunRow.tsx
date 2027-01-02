'use client';

import { useContext, type JSX, type ReactNode, type RefObject } from 'react';
import type { PipelineRunArtifactReceiptV1 } from '@canopy/protocol/agent-artifacts';
import {
  ListRowStatic,
  ListRow,
  Button,
  Tooltip,
  DagProgressDots,
  GroupedDiffStats,
  StatusGlyph,
  type DagJobMeta,
  joinDetails,
} from '@canopy/ui-shared/components';
import {
  formatElapsed,
  OPERATIONAL_STATUS_COLORS,
  runStatusGlyphState,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import {
  GitHubIcon,
  CirclePauseIcon,
  StopFilledIcon,
  PlayIcon,
  PipelineIcon,
  GitPullRequestIcon,
  GitMergeQueueIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  githubWorkflowRunDag,
  githubWorkflowRunRowStatus,
  githubWorkflowRunRowTitle,
  type GitHubWorkflowRunRowData,
} from '../github/GitHubWorkflowRunRow';
import {
  pipelineRunDag,
  type PipelineRunExecutionState,
} from '../pipeline/PipelineRunRows';
import {
  DrawerRow,
  InspectorOpenAction,
  InspectorSection,
  InspectorSubtitle,
} from './DrawerRow';
import { DrawerRowPresentationContext } from './drawer-presentation';

export type BackgroundTrayRunStatus =
  | 'unavailable'
  | 'running'
  | 'needs-input'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'completed';

export type BackgroundTrayRunKind = 'pipeline' | 'github' | 'github-pr';

export interface BackgroundTrayRunDag {
  readonly tiers: string[][];
  readonly jobs: Record<string, DagJobMeta>;
}

export interface BackgroundTrayRun {
  readonly id: string;
  readonly kind: BackgroundTrayRunKind;
  readonly name: string;
  readonly status: BackgroundTrayRunStatus;
  readonly startedAt: number | null;
  readonly dag: BackgroundTrayRunDag | null;
  readonly question: string | null;
  readonly repository: string | null;
  readonly statusLabel?: string;
  readonly diffStats?: {
    readonly insertions: number;
    readonly deletions: number;
  };
  readonly pullRequestState?: 'open' | 'merge-queue' | 'merged' | 'closed';
  readonly note?: string;
}

export const RUN_STATUS_LABELS: Record<BackgroundTrayRunStatus, string> = {
  unavailable: 'Status unavailable',
  running: 'Running',
  'needs-input': 'Needs input',
  paused: 'Paused',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  completed: 'Completed',
};

const RUN_GLYPH_STATES: Record<BackgroundTrayRunStatus, StatusGlyphState> = {
  unavailable: 'needs-you',
  running: 'running',
  'needs-input': 'needs-you',
  paused: 'paused',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  completed: 'done',
};

export function isFinishedTrayRun(status: BackgroundTrayRunStatus): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'completed'
  );
}

export function pipelineTrayRunStatus(
  status: string,
  pendingPauses: PipelineRunExecutionState['pending_pauses'],
): BackgroundTrayRunStatus {
  switch (status) {
    case 'paused':
      return pendingPauses?.some((pause) => pause.kind === 'input') === true
        ? 'needs-input'
        : 'paused';
    case 'success':
      return 'succeeded';
    case 'failure':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'running';
  }
}

export function runDisplayName(run: BackgroundTrayRun): string {
  const name = run.name.trim();
  if (name !== '') return name;
  return run.kind === 'pipeline'
    ? 'Pipeline run'
    : run.kind === 'github'
      ? 'GitHub run'
      : 'Pull request';
}

export function pipelineBackgroundTrayRun(
  id: string,
  receipt: Pick<
    PipelineRunArtifactReceiptV1,
    'pipelineName' | 'startedAt' | 'queuedAt'
  >,
  status: string,
  state: PipelineRunExecutionState | undefined,
): BackgroundTrayRun {
  const input = state?.pending_pauses?.find((pause) => pause.kind === 'input');
  const startedAt = Date.parse(receipt.startedAt ?? receipt.queuedAt);
  return {
    id,
    kind: 'pipeline',
    name: receipt.pipelineName,
    status: pipelineTrayRunStatus(status, state?.pending_pauses),
    startedAt: Number.isNaN(startedAt) ? null : startedAt,
    dag: state === undefined ? null : pipelineRunDag(state),
    question: input?.request?.message ?? input?.request?.title ?? null,
    repository: null,
  };
}

export function githubBackgroundTrayRun(
  id: string,
  run: GitHubWorkflowRunRowData,
): BackgroundTrayRun {
  const { active, tone } = githubWorkflowRunRowStatus(run.state);
  const startedAt =
    run.startedAt === undefined ? Number.NaN : Date.parse(run.startedAt);
  return {
    id,
    kind: 'github',
    name: githubWorkflowRunRowTitle(run),
    status: active
      ? 'running'
      : tone === 'success'
        ? 'succeeded'
        : tone === 'failed' || tone === 'warning'
          ? 'failed'
          : tone === 'paused'
            ? 'cancelled'
            : 'completed',
    startedAt: Number.isNaN(startedAt) ? null : startedAt,
    dag: githubWorkflowRunDag(run),
    question: null,
    repository: run.repository,
  };
}

export interface GitHubPullRequestRowData {
  readonly repository: string;
  readonly number: number;
  readonly title?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly baseRefName: string;
  readonly queue: { readonly position: number | null } | null;
}

export function githubPullRequestBackgroundTrayRun(
  id: string,
  pr: GitHubPullRequestRowData,
): BackgroundTrayRun {
  const queued =
    pr.queue === null
      ? null
      : pr.queue.position === null
        ? 'in the merge queue'
        : `position ${pr.queue.position} in the merge queue`;
  return {
    id,
    kind: 'github-pr',
    ...(pr.additions !== undefined && pr.deletions !== undefined
      ? { diffStats: { insertions: pr.additions, deletions: pr.deletions } }
      : {}),
    pullRequestState:
      pr.state === 'open' && pr.queue !== null ? 'merge-queue' : pr.state,
    name: pr.title ? `#${pr.number} ${pr.title}` : `#${pr.number}`,
    status:
      pr.state === 'merged'
        ? 'succeeded'
        : pr.state === 'closed'
          ? 'cancelled'
          : 'running',
    statusLabel:
      pr.state === 'merged'
        ? 'Merged'
        : pr.state === 'closed'
          ? 'Closed'
          : queued === null
            ? 'Open'
            : 'In merge queue',
    startedAt: null,
    dag: null,
    question: null,
    repository: pr.repository,
    note:
      pr.state === 'open' && queued !== null
        ? `into ${pr.baseRefName} · ${queued}`
        : `into ${pr.baseRefName}`,
  };
}

function runningJobs(dag: BackgroundTrayRunDag | null): string | null {
  if (dag === null) return null;
  const names = dag.tiers.flat().flatMap((jobId) => {
    const job = dag.jobs[jobId];
    return job?.status === 'running' || job?.status === 'restarting'
      ? [job.name]
      : [];
  });
  return names.length === 0 ? null : names.join(', ');
}

export interface RunRowActions {
  readonly onStop?: (runId: string) => void;
  readonly onRespond?: (runId: string) => void;
  readonly onResume?: (runId: string) => void;
  readonly onDismiss?: (runId: string) => void;
  readonly onOpen?: (runId: string) => void;
  readonly onJobClick?: (runId: string, jobId: string) => void;
  readonly renderWatcher?: (run: BackgroundTrayRun) => ReactNode;
}

export interface RunRowProps extends RunRowActions {
  readonly run: BackgroundTrayRun;
  readonly now: number;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly topInset: number;
}

type RunActionTone = 'accent' | 'destructive' | 'quiet';
function runActionAriaLabel(run: BackgroundTrayRun, suffix: string): string {
  if (run.kind === 'github-pr') return 'Dismiss pull request';
  switch (suffix) {
    case 'stop':
      return 'Stop run';
    case 'respond':
      return 'Respond to run';
    case 'resume':
      return 'Resume run';
    default:
      return 'Dismiss run';
  }
}

function runAction(
  run: BackgroundTrayRun,
  { onStop, onRespond, onResume, onDismiss }: RunRowActions,
): {
  label: string;
  suffix: string;
  tone: RunActionTone;
  handler?: (runId: string) => void;
} {
  switch (run.status) {
    case 'running':
      return {
        label: 'Stop',
        suffix: 'stop',
        tone: 'destructive',
        handler: run.kind === 'pipeline' ? onStop : undefined,
      };
    case 'needs-input':
    case 'paused': {
      const handler = run.status === 'paused' ? onResume : onRespond;
      if (handler === undefined && run.kind === 'pipeline') {
        return {
          label: 'Stop',
          suffix: 'stop',
          tone: 'destructive',
          handler: onStop,
        };
      }
      return run.status === 'paused'
        ? { label: 'Resume', suffix: 'resume', tone: 'quiet', handler }
        : { label: 'View', suffix: 'respond', tone: 'accent', handler };
    }
    default:
      return {
        label: 'Hide',
        suffix: 'dismiss',
        tone: 'quiet',
        handler: onDismiss,
      };
  }
}

const PR_STATE_APPEARANCE = {
  open: {
    Icon: GitPullRequestIcon,
    color: OPERATIONAL_STATUS_COLORS.success.foreground,
  },
  'merge-queue': {
    Icon: GitMergeQueueIcon,
    color: 'fg-warning-strong',
  },
  merged: {
    Icon: GitMergeIcon,
    color: OPERATIONAL_STATUS_COLORS.merged.foreground,
  },
  closed: {
    Icon: GitPullRequestClosedIcon,
    color: OPERATIONAL_STATUS_COLORS.failed.foreground,
  },
};

const RUN_ACTION_VARIANTS = {
  accent: 'primary',
  destructive: 'ghost-destructive',
  quiet: 'ghost',
} as const;

export function RunJobRows({
  run,
  dag,
  now,
  onJobClick,
  canOpenJob,
}: {
  readonly run: BackgroundTrayRun;
  readonly dag: BackgroundTrayRunDag;
  readonly now: number;
  readonly onJobClick?: (runId: string, jobId: string) => void;
  readonly canOpenJob?: (jobId: string) => boolean;
}): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  const modal = presentation === 'modal';
  return (
    <div
      className={`${REPLAY_BLOCK_CLASS} flex flex-col ${modal ? '' : presentation === 'legacy' ? 'pr-17' : 'pr-9.5'}`}
      data-testid="background-tray-run-jobs"
    >
      {dag.tiers.map((tier, index) => (
        <ul
          key={index}
          className="-mx-2 flex flex-col"
          data-testid="dag-progress-tier"
        >
          {tier.map((jobId) => {
            const job = dag.jobs[jobId];
            if (job === undefined) return null;
            const started = job.startedAt ? Date.parse(job.startedAt) : NaN;
            const ended = job.completedAt ? Date.parse(job.completedAt) : now;
            const time = Number.isNaN(started)
              ? null
              : formatElapsed(Math.max(0, ended - started));
            const state = runStatusGlyphState(job.status) ?? 'queued';
            const accessibleName = `${job.name}: ${job.outcomeLabel?.toLowerCase() ?? job.status ?? 'pending'}`;
            const opens =
              onJobClick !== undefined && (canOpenJob?.(jobId) ?? true);
            const name = <span title={job.name}>{job.name}</span>;
            const glyph =
              presentation !== 'legacy' &&
              state === 'paused' &&
              run.status === 'needs-input' ? (
                <CirclePauseIcon
                  size={14}
                  drawnStrokeWidth={1.5}
                  className="fg-warning-strong"
                  aria-hidden="true"
                />
              ) : (
                <StatusGlyph state={state} size={14} />
              );
            const facts = (
              <span className="flex items-center gap-2.5 text-s fg-tertiary">
                {(job.outcomeLabel !== undefined ||
                  job.status === 'skipped') && (
                  <span>{job.outcomeLabel ?? 'Skipped'}</span>
                )}
                {time !== null && <span>{time}</span>}
              </span>
            );
            return (
              <li
                key={jobId}
                data-job-state={state}
                {...(opens
                  ? {}
                  : { 'data-job-id': jobId, 'aria-label': accessibleName })}
              >
                {opens ? (
                  <ListRow
                    focusInset
                    icon={glyph}
                    trailing={facts}
                    onClick={(): void => onJobClick?.(run.id, jobId)}
                    data-job-id={jobId}
                    aria-label={accessibleName}
                  >
                    {name}
                  </ListRow>
                ) : (
                  <ListRowStatic icon={glyph} trailing={facts}>
                    {name}
                  </ListRowStatic>
                )}
              </li>
            );
          })}
        </ul>
      ))}
    </div>
  );
}

function runElapsedLabel(run: BackgroundTrayRun, now: number): string {
  const fallback = run.statusLabel ?? RUN_STATUS_LABELS[run.status];
  if (run.startedAt === null) return fallback;
  if (!isFinishedTrayRun(run.status))
    return formatElapsed(Math.max(0, now - run.startedAt));
  const ends = Object.values(run.dag?.jobs ?? {})
    .flatMap((job) => (job.completedAt ? [Date.parse(job.completedAt)] : []))
    .filter((time) => Number.isFinite(time) && time >= (run.startedAt ?? 0));
  return ends.length > 0
    ? formatElapsed(Math.max(...ends) - run.startedAt)
    : fallback;
}

function LegacyRunRow({
  run,
  now,
  open,
  onToggle,
  listRef,
  topInset,
  ...actions
}: RunRowProps): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  const redesigned = false;
  const elapsedLabel = runElapsedLabel(run, now);
  const statusLabel = run.statusLabel ?? RUN_STATUS_LABELS[run.status];
  const { onOpen, onJobClick, renderWatcher } = actions;
  const action = runAction(run, actions);
  const { handler } = action;
  const current = runningJobs(run.dag);
  const { Icon: PullRequestIcon, color: pullRequestColor } =
    PR_STATE_APPEARANCE[
      run.pullRequestState ??
        (run.status === 'succeeded'
          ? 'merged'
          : run.status === 'cancelled'
            ? 'closed'
            : 'open')
    ];
  const watcher = renderWatcher?.(run) ?? null;
  const actionLabel =
    !redesigned || !handler
      ? null
      : action.suffix === 'resume'
        ? 'Resume'
        : action.suffix === 'respond'
          ? 'Answer'
          : null;
  const actionRunName = (
    <span className="sr-only">
      {' '}
      <span className={REPLAY_MASK_CLASS}>{runDisplayName(run)}</span>
    </span>
  );
  const openBesideAction =
    actionLabel !== null && action.suffix === 'resume' && onOpen !== undefined;
  const linkRow =
    redesigned && run.kind === 'github-pr' && presentation !== 'modal';
  const note =
    run.status === 'needs-input'
      ? run.question
      : run.status === 'paused'
        ? RUN_STATUS_LABELS[run.status]
        : null;
  const dots =
    run.dag === null || run.dag.tiers.length === 0 ? null : (
      <span className={REPLAY_BLOCK_CLASS}>
        <DagProgressDots tiers={run.dag.tiers} jobs={run.dag.jobs} />
      </span>
    );
  const details =
    run.kind !== 'pipeline' ? (
      <p
        className={`min-w-0 flex-1 truncate ${redesigned ? '' : 'fg-secondary'}`}
      >
        <span className={REPLAY_BLOCK_CLASS}>{run.repository}</span>
        {current !== null && (
          <span className="fg-tertiary">
            {' · '}
            <span className={REPLAY_MASK_CLASS}>{current}</span>
            {' running'}
          </span>
        )}
        {run.note !== undefined && (
          <span
            className={`${REPLAY_BLOCK_CLASS} fg-tertiary`}
          >{` · ${run.note}`}</span>
        )}
      </p>
    ) : current !== null ? (
      <p
        className={`min-w-0 flex-1 truncate ${redesigned ? '' : 'fg-secondary'}`}
      >
        <span className={REPLAY_MASK_CLASS}>{current}</span>
        <span className="fg-tertiary"> · running</span>
      </p>
    ) : null;
  const watcherOnDetails = !redesigned && run.dag === null && details !== null;
  return (
    <DrawerRow
      rowKey={`run:${run.id}`}
      testId={`background-tray-run-${run.id}`}
      glyph={
        run.kind === 'github-pr' ? (
          <PullRequestIcon
            size={14}
            aria-hidden="true"
            className={pullRequestColor}
          />
        ) : run.status !== 'running' ? (
          <StatusGlyph state={RUN_GLYPH_STATES[run.status]} size={14} />
        ) : run.kind === 'github' ? (
          <GitHubIcon size={14} aria-hidden="true" />
        ) : (
          <PipelineIcon size="sm" aria-hidden="true" />
        )
      }
      running={run.kind !== 'github-pr' && run.status === 'running'}
      name={<span className={REPLAY_MASK_CLASS}>{runDisplayName(run)}</span>}
      headerAccessory={
        redesigned &&
        (run.kind === 'pipeline' || linkRow) &&
        presentation !== 'modal'
          ? watcher
          : undefined
      }
      detail={
        dots === null && note === null ? undefined : (
          <span className="flex min-w-0 items-center gap-2">
            {dots}
            {note !== null && (
              <span className={`${REPLAY_BLOCK_CLASS} min-w-0 truncate`}>
                {note}
              </span>
            )}
          </span>
        )
      }
      trailing={
        actionLabel !== null ? (
          <span className="sr-only">{statusLabel}</span>
        ) : redesigned ? (
          <>
            {elapsedLabel}
            {elapsedLabel !== statusLabel && (
              <span className="sr-only"> · {statusLabel}</span>
            )}
          </>
        ) : run.status !== 'running' || run.startedAt === null ? (
          <span
            className={
              run.kind === 'github-pr' && run.status === 'succeeded'
                ? OPERATIONAL_STATUS_COLORS.merged.foreground
                : undefined
            }
          >
            {run.statusLabel ?? RUN_STATUS_LABELS[run.status]}
          </span>
        ) : run.startedAt !== null ? (
          formatElapsed(now - run.startedAt)
        ) : undefined
      }
      openAction={
        onOpen && !(handler && action.suffix === 'respond') && !openBesideAction
          ? {
              label: run.kind === 'pipeline' ? 'Open run' : 'Open on GitHub',
              onClick: (): void => onOpen(run.id),
            }
          : undefined
      }
      attention={run.status === 'needs-input'}
      action={
        actionLabel !== null && handler ? (
          <span className="flex items-center gap-1">
            {openBesideAction && (
              <Button
                variant="ghost"
                size="compact"
                data-testid="background-tray-row-open"
                onClick={(): void => onOpen?.(run.id)}
              >
                Open run
                {actionRunName}
              </Button>
            )}
            <Button
              variant={action.tone === 'accent' ? 'primary' : 'secondary'}
              size="compact"
              data-testid={`background-tray-run-${run.id}-${action.suffix}`}
              onClick={(): void => handler(run.id)}
            >
              {actionLabel}
              {actionRunName}
            </Button>
          </span>
        ) : redesigned ? (
          handler && !isFinishedTrayRun(run.status) ? (
            <Tooltip label={action.label}>
              <Button
                variant={action.tone === 'accent' ? 'primary' : 'ghost'}
                size="compact"
                iconOnly
                aria-label={runActionAriaLabel(run, action.suffix)}
                data-testid={`background-tray-run-${run.id}-${action.suffix}`}
                onClick={(): void => handler(run.id)}
              >
                <StopFilledIcon size="xs" />
              </Button>
            </Tooltip>
          ) : undefined
        ) : handler ? (
          <Button
            variant={RUN_ACTION_VARIANTS[action.tone]}
            size="sm"
            className="min-w-full"
            aria-label={runActionAriaLabel(run, action.suffix)}
            data-testid={`background-tray-run-${run.id}-${action.suffix}`}
            onClick={(): void => handler(run.id)}
          >
            {action.label}
          </Button>
        ) : undefined
      }
      inspector={
        linkRow
          ? undefined
          : {
              open,
              onToggle,
              footer:
                redesigned &&
                watcher !== null &&
                !isFinishedTrayRun(run.status) ? (
                  run.kind === 'pipeline' ? (
                    <p className="min-w-0 flex-1">
                      The result will be sent to this chat when it finishes.
                    </p>
                  ) : (
                    watcher
                  )
                ) : undefined,
              render: (): JSX.Element => (
                <>
                  {redesigned &&
                    run.status === 'needs-input' &&
                    run.question !== null && (
                      <InspectorSubtitle>
                        <p
                          className={`${REPLAY_BLOCK_CLASS} whitespace-pre-wrap break-words`}
                          data-testid="background-tray-run-question"
                        >
                          {run.question}
                        </p>
                      </InspectorSubtitle>
                    )}
                  {redesigned && details !== null && (
                    <InspectorSubtitle>{details}</InspectorSubtitle>
                  )}
                  {run.dag !== null &&
                    run.dag.tiers.some((tier) => tier.length > 0) && (
                      <InspectorSection>
                        <RunJobRows
                          run={run}
                          dag={run.dag}
                          now={now}
                          onJobClick={onJobClick}
                        />
                      </InspectorSection>
                    )}
                  {!redesigned && watcher !== null && !watcherOnDetails && (
                    <div className="flex min-w-0 items-center">{watcher}</div>
                  )}
                  {!redesigned &&
                    run.status === 'needs-input' &&
                    run.question !== null && (
                      <p
                        className={`${REPLAY_BLOCK_CLASS} line-clamp-3 fg-secondary`}
                        data-testid="background-tray-run-question"
                      >
                        {run.question}
                      </p>
                    )}
                  {watcherOnDetails ? (
                    <div className="flex min-w-0 items-center gap-2">
                      {details}
                      {watcher}
                    </div>
                  ) : (
                    !redesigned && details
                  )}
                  {!redesigned && onOpen && (
                    <InspectorOpenAction
                      label={
                        run.kind === 'pipeline' ? 'Open run' : 'Open on GitHub'
                      }
                      onClick={(): void => onOpen(run.id)}
                    />
                  )}
                </>
              ),
            }
      }
      listRef={listRef}
      topInset={topInset}
    />
  );
}

export function RunRow(props: RunRowProps): JSX.Element {
  const presentation = useContext(DrawerRowPresentationContext);
  const { run, onOpen, listRef, topInset } = props;
  if (run.status === 'unavailable') {
    return (
      <DrawerRow
        rowKey={`run:${run.id}`}
        testId={`background-tray-run-${run.id}`}
        listRef={listRef}
        topInset={topInset}
        glyph={<PipelineIcon size="sm" aria-hidden="true" />}
        name={<span className={REPLAY_MASK_CLASS}>{runDisplayName(run)}</span>}
        detail={RUN_STATUS_LABELS.unavailable}
        action={
          onOpen && (
            <Button
              variant="ghost"
              size="compact"
              data-testid="background-tray-row-open"
              onClick={() => onOpen(run.id)}
            >
              Open run
              <span className={`sr-only ${REPLAY_MASK_CLASS}`}>
                {' '}
                {runDisplayName(run)}
              </span>
            </Button>
          )
        }
      />
    );
  }
  return presentation === 'legacy' ? (
    <LegacyRunRow {...props} />
  ) : (
    <DrawerRunRow {...props} />
  );
}

function DrawerRunRow({
  run,
  now,
  open,
  onToggle,
  listRef,
  topInset,
  ...actions
}: RunRowProps): JSX.Element {
  const { onOpen, onRespond, onResume, onStop, onJobClick, renderWatcher } =
    actions;
  const paused = run.status === 'paused';
  const needsInput = run.status === 'needs-input';
  const finished = isFinishedTrayRun(run.status);
  const isPr = run.kind === 'github-pr';
  const hasJobs = run.dag !== null && Object.keys(run.dag.jobs).length > 0;
  const hasDetails =
    !isPr && (hasJobs || Boolean(run.note) || Boolean(run.repository));
  const prAppearance =
    PR_STATE_APPEARANCE[
      run.pullRequestState ??
        (run.status === 'succeeded'
          ? 'merged'
          : run.status === 'cancelled'
            ? 'closed'
            : 'open')
    ];
  const Glyph = prAppearance.Icon;
  const elapsed = runElapsedLabel(run, now);
  const label = run.statusLabel ?? RUN_STATUS_LABELS[run.status];
  const status =
    elapsed === label
      ? label
      : joinDetails([label, <span className="tabular-nums">{elapsed}</span>]);
  const actionRunName = (
    <span className="sr-only">
      {' '}
      <span className={REPLAY_MASK_CLASS}>{runDisplayName(run)}</span>
    </span>
  );
  const action =
    needsInput && onRespond ? (
      <span className="flex pl-1">
        <Button
          variant="primary"
          size="compact"
          data-testid={`background-tray-run-${run.id}-respond`}
          onClick={() => onRespond(run.id)}
        >
          Answer{actionRunName}
        </Button>
      </span>
    ) : paused ? (
      <span className="flex items-center">
        {onOpen && (
          <Button
            variant="ghost"
            size="compact"
            data-testid="background-tray-row-open"
            onClick={() => onOpen(run.id)}
          >
            Open run{actionRunName}
          </Button>
        )}
        <Tooltip
          label={
            onResume ? 'Resume run' : 'Resume is not available in this view.'
          }
        >
          <span className="inline-flex">
            <Button
              variant="ghost"
              size="compact"
              iconOnly
              aria-label="Resume run"
              disabled={!onResume}
              aria-description={
                onResume ? undefined : 'Resume is not available in this view.'
              }
              data-testid={`background-tray-run-${run.id}-resume`}
              onClick={() => onResume?.(run.id)}
            >
              <PlayIcon size="sm" fill="currentColor" />
              {actionRunName}
            </Button>
          </span>
        </Tooltip>
      </span>
    ) : !finished && run.kind === 'pipeline' ? (
      <Tooltip
        label={onStop ? 'Stop run' : 'Stop is not available in this view.'}
      >
        <span className="inline-flex">
          <Button
            variant="ghost"
            size="compact"
            iconOnly
            aria-label="Stop run"
            disabled={!onStop}
            aria-description={
              onStop ? undefined : 'Stop is not available in this view.'
            }
            data-testid={`background-tray-run-${run.id}-stop`}
            onClick={() => onStop?.(run.id)}
          >
            <StopFilledIcon size="sm" />
          </Button>
        </span>
      </Tooltip>
    ) : undefined;
  const jobDots =
    run.dag && hasJobs ? (
      <span className={`${REPLAY_BLOCK_CLASS} flex`}>
        <DagProgressDots tiers={run.dag.tiers} jobs={run.dag.jobs} />
      </span>
    ) : undefined;
  return (
    <DrawerRow
      rowKey={`run:${run.id}`}
      testId={`background-tray-run-${run.id}`}
      listRef={listRef}
      topInset={topInset}
      glyph={
        isPr ? (
          <Glyph size="sm" className={prAppearance.color} />
        ) : run.status !== 'running' ? (
          <StatusGlyph state={RUN_GLYPH_STATES[run.status]} size={14} />
        ) : run.kind === 'github' ? (
          <GitHubIcon size="sm" />
        ) : (
          <PipelineIcon size="sm" />
        )
      }
      name={<span className={REPLAY_MASK_CLASS}>{runDisplayName(run)}</span>}
      detail={
        isPr ? undefined : needsInput ? (
          <span
            className={REPLAY_BLOCK_CLASS}
            data-testid="background-tray-run-question"
          >
            {run.question}
          </span>
        ) : paused ? (
          'Paused'
        ) : jobDots ? (
          status
        ) : undefined
      }
      status={isPr || paused || needsInput || jobDots ? undefined : status}
      trailing={
        isPr && run.diffStats ? (
          <GroupedDiffStats
            insertions={run.diffStats.insertions}
            deletions={run.diffStats.deletions}
          />
        ) : !isPr && !paused && !needsInput ? (
          jobDots
        ) : undefined
      }
      trailingOverflow={isPr ? 'keep' : 'clip'}
      headerAccessory={renderWatcher?.(run)}
      running={run.kind !== 'github-pr' && run.status === 'running'}
      attention={needsInput}
      action={action}
      openAction={
        onOpen && !paused && !(needsInput && onRespond)
          ? {
              label: run.kind === 'pipeline' ? 'Open run' : 'Open on GitHub',
              onClick: () => onOpen(run.id),
              external: run.kind !== 'pipeline',
            }
          : undefined
      }
      inspector={
        hasDetails
          ? {
              open,
              onToggle,
              render: () => (
                <>
                  {run.repository && (
                    <p className={`${REPLAY_BLOCK_CLASS} text-s fg-tertiary`}>
                      {run.repository}
                    </p>
                  )}
                  {run.note && (
                    <p className={`${REPLAY_BLOCK_CLASS} text-s fg-secondary`}>
                      {run.note}
                    </p>
                  )}
                  {run.dag && hasJobs && (
                    <RunJobRows
                      run={run}
                      dag={run.dag}
                      now={now}
                      onJobClick={onJobClick}
                    />
                  )}
                </>
              ),
            }
          : undefined
      }
    />
  );
}
