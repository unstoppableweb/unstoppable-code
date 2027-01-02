'use client';

import {
  Button,
  ControlButton,
  DagProgressDots,
  StatusGlyph,
  type DagJobMeta,
} from '@canopy/ui-shared/components';
import { StepRow } from '@canopy/ui-shared/components/chat';
import {
  memo,
  useId,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  formatRelativeTime,
  type StatusBadgeTone,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';
import { ArrowUpRightIcon, GitHubIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { githubWorkflowJobTiers } from './github-workflow-job-tiers';
import {
  githubWorkflowDefinitionTiers,
  type GitHubWorkflowRunRowGraph,
} from './github-workflow-definition-tiers';

export type GitHubWorkflowRunRowState =
  | { readonly kind: 'intermediate'; readonly status: string }
  | { readonly kind: 'terminal'; readonly conclusion: string }
  | {
      readonly kind: 'unsupported';
      readonly status: string | null;
      readonly conclusion: string | null;
      readonly terminal: boolean;
    };

export type { GitHubWorkflowRunRowJob } from '@canopy/ui-shared/lib/github-workflow-display';
export { githubWorkflowJobDagStatus } from '@canopy/ui-shared/lib/github-workflow-display';
import {
  githubWorkflowJobDagStatus,
  type GitHubWorkflowRunRowJob,
} from '@canopy/ui-shared/lib/github-workflow-display';

export interface GitHubWorkflowRunRowData {
  readonly repository: string;
  readonly runId: string;
  readonly runAttempt: number;
  readonly workflowName?: string;
  readonly runNumber?: number;
  readonly htmlUrl: string;
  readonly state: GitHubWorkflowRunRowState;
  readonly startedAt?: string;
  readonly observedAt: string;
  readonly jobs?: readonly GitHubWorkflowRunRowJob[];
  readonly definition?: GitHubWorkflowRunRowGraph;
}

export interface GitHubWorkflowRunRowStatus {
  readonly label: string;
  readonly tone: StatusBadgeTone;
  readonly muted: boolean;
  readonly active: boolean;
}

const INTERMEDIATE_LABELS: Readonly<Record<string, string>> = {
  requested: 'requested',
  queued: 'queued',
  pending: 'pending',
  waiting: 'waiting',
  in_progress: 'in progress',
};

const TERMINAL_LABELS: Readonly<Record<string, string>> = {
  action_required: 'action required',
  cancelled: 'cancelled',
  failure: 'failure',
  neutral: 'neutral',
  skipped: 'skipped',
  stale: 'stale',
  startup_failure: 'startup failure',
  success: 'success',
  timed_out: 'timed out',
};

function terminalTone(conclusion: string): StatusBadgeTone {
  switch (conclusion) {
    case 'success':
      return 'success';
    case 'failure':
    case 'timed_out':
    case 'startup_failure':
      return 'failed';
    case 'action_required':
      return 'warning';
    case 'cancelled':
      return 'paused';
    default:
      return 'neutral';
  }
}

export function githubWorkflowRunRowStatus(
  state: GitHubWorkflowRunRowState,
): GitHubWorkflowRunRowStatus {
  if (state.kind === 'intermediate') {
    const label =
      INTERMEDIATE_LABELS[state.status] ?? state.status.replace(/_/g, ' ');
    return state.status === 'in_progress'
      ? { label, tone: 'active', muted: false, active: true }
      : { label, tone: 'paused', muted: true, active: true };
  }
  if (state.kind === 'terminal') {
    return {
      label:
        TERMINAL_LABELS[state.conclusion] ??
        state.conclusion.replace(/_/g, ' '),
      tone: terminalTone(state.conclusion),
      muted: false,
      active: false,
    };
  }
  const raw = state.terminal ? state.conclusion : state.status;
  return {
    label: raw
      ? raw.replace(/_/g, ' ')
      : state.terminal
        ? 'completed'
        : 'running',
    tone: 'neutral',
    muted: !state.terminal,
    active: !state.terminal,
  };
}

export function githubWorkflowRunRowTitle(
  run: Pick<
    GitHubWorkflowRunRowData,
    'workflowName' | 'runNumber' | 'runId' | 'runAttempt'
  >,
): string {
  const workflowName = run.workflowName?.trim();
  const runRef =
    run.runNumber !== undefined ? `#${run.runNumber}` : `#${run.runId}`;
  const lead = workflowName ? `${workflowName} ${runRef}` : `Run ${runRef}`;
  return run.runAttempt > 1 ? `${lead} · attempt ${run.runAttempt}` : lead;
}

const JOB_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  skipped: 'Skipped',
  neutral: 'Neutral',
  stale: 'Stale',
};

function githubWorkflowRunTiers(
  run: Pick<GitHubWorkflowRunRowData, 'definition' | 'jobs'>,
): { tiers: string[][]; jobs: Record<string, DagJobMeta> } {
  const observed = run.jobs ?? [];
  if (run.definition && run.definition.jobs.length > 0) {
    return githubWorkflowDefinitionTiers(run.definition, observed);
  }
  return {
    tiers: githubWorkflowJobTiers(observed),
    jobs: Object.fromEntries(
      observed.map((job) => [
        job.jobId,
        {
          jobId: job.jobId,
          name: job.name,
          status: githubWorkflowJobDagStatus(job),
          ...(job.startedAt ? { startedAt: job.startedAt } : {}),
          ...(job.completedAt ? { completedAt: job.completedAt } : {}),
        },
      ]),
    ),
  };
}

export function githubWorkflowRunDag(
  run: Pick<GitHubWorkflowRunRowData, 'definition' | 'jobs'>,
): { tiers: string[][]; jobs: Record<string, DagJobMeta> } {
  const layout = githubWorkflowRunTiers(run);
  const jobs = { ...layout.jobs };
  for (const observed of run.jobs ?? []) {
    const meta = jobs[observed.jobId];
    const label =
      observed.status === 'completed' && observed.conclusion !== null
        ? JOB_OUTCOME_LABELS[observed.conclusion]
        : undefined;
    if (meta !== undefined && label !== undefined) {
      jobs[observed.jobId] = { ...meta, outcomeLabel: label };
    }
  }
  return { tiers: layout.tiers, jobs };
}

function githubWorkflowRunGlyphState(
  status: GitHubWorkflowRunRowStatus,
): StatusGlyphState | null {
  if (status.active) return status.tone === 'active' ? 'running' : 'queued';
  switch (status.tone) {
    case 'success':
      return 'done';
    case 'failed':
      return 'failed';
    case 'warning':
      return 'needs-you';
    case 'paused':
      return 'cancelled';
    default:
      return null;
  }
}

const MAX_JOB_DOTS = 12;

const JOB_STATUS_WORDS: Readonly<
  Record<NonNullable<DagJobMeta['status']>, string>
> = {
  pending: 'not started',
  running: 'running',
  restarting: 'restarting',
  success: 'passed',
  failure: 'failed',
  paused: 'waiting',
  cancelled: 'cancelled',
  skipped: 'skipped',
};

export function githubWorkflowRunJobsDescription(
  tiers: readonly (readonly string[])[],
  jobs: Readonly<Record<string, DagJobMeta>>,
): string | undefined {
  const ordered = tiers.flat().flatMap((jobId) => {
    const job = jobs[jobId];
    return job ? [job] : [];
  });
  if (ordered.length === 0) return undefined;
  const state = (job: DagJobMeta): string =>
    job.outcomeLabel !== undefined
      ? job.outcomeLabel.toLowerCase()
      : job.status === undefined
        ? 'not started'
        : JOB_STATUS_WORDS[job.status];
  if (ordered.length <= MAX_JOB_DOTS) {
    return `Jobs: ${ordered.map((job) => `${job.name} ${state(job)}`).join(', ')}.`;
  }
  const counts = new Map<string, number>();
  for (const job of ordered) {
    counts.set(state(job), (counts.get(state(job)) ?? 0) + 1);
  }
  return `${ordered.length} jobs: ${[...counts].map(([word, count]) => `${count} ${word}`).join(', ')}.`;
}

export interface GitHubWorkflowRunRowProps {
  run: GitHubWorkflowRunRowData;
  onOpen: () => void;
  renderJobs?: () => ReactNode;
  renderWatcherButton?: () => ReactNode;
  dataTestId?: string;
}

export const GitHubWorkflowRunRow = memo(function GitHubWorkflowRunRow({
  run,
  onOpen,
  renderJobs,
  renderWatcherButton,
  dataTestId,
}: GitHubWorkflowRunRowProps): JSX.Element {
  const status = githubWorkflowRunRowStatus(run.state);
  const title = githubWorkflowRunRowTitle(run);
  const layout = useMemo(
    () => githubWorkflowRunDag({ definition: run.definition, jobs: run.jobs }),
    [run.definition, run.jobs],
  );
  const glyphState = githubWorkflowRunGlyphState(status);
  const details = [
    glyphState === null ? undefined : status.label,
    run.repository,
    run.startedAt ? formatRelativeTime(run.startedAt) : undefined,
  ]
    .filter((part): part is string => typeof part === 'string' && part !== '')
    .join(' · ');
  const watcher = renderWatcherButton?.();
  const description = [
    run.startedAt ? `Started ${formatRelativeTime(run.startedAt)}.` : undefined,
    githubWorkflowRunJobsDescription(layout.tiers, layout.jobs),
  ]
    .filter((part): part is string => part !== undefined)
    .join(' ');
  const descriptionId = useId();
  const jobsListId = useId();
  const [jobsOpen, setJobsOpen] = useState(false);
  const jobCount = Object.keys(layout.jobs).length;
  const drawsDots = jobCount <= MAX_JOB_DOTS;
  const jobMarks =
    jobCount === 0 ? null : (
      <>
        {drawsDots ? (
          <span className={`${REPLAY_BLOCK_CLASS} hidden @min-md/run:flex`}>
            <DagProgressDots tiers={layout.tiers} jobs={layout.jobs} />
          </span>
        ) : null}
        <span
          className={`text-xs tabular-nums fg-tertiary ${drawsDots ? '@min-md/run:hidden' : ''}`}
        >
          {jobCount} {jobCount === 1 ? 'job' : 'jobs'}
        </span>
      </>
    );
  return (
    <div
      className="@container/run flex min-w-0 flex-col"
      data-testid={dataTestId ?? `github-workflow-run-card-${run.runId}`}
      data-run-status={status.label}
    >
      <div className="relative flex min-w-0 items-center gap-1">
        <ControlButton
          type="button"
          data-testid={`github-workflow-run-open-${run.runId}`}
          presentation="capability-trigger"
          appearance={{ layout: 'row' }}
          onClick={onOpen}
          aria-label={`Open ${title} in ${run.repository} on GitHub, ${status.label}`}
          aria-describedby={description === '' ? undefined : descriptionId}
        >
          <StepRow
            step
            icon={<GitHubIcon size="sm" />}
            label={title}
            detail={`· ${details}`}
            extent="fill"
            trailing={
              <span className="flex shrink-0 fg-tertiary" aria-hidden="true">
                <ArrowUpRightIcon size="sm" />
              </span>
            }
          />
        </ControlButton>
        {jobMarks === null ? null : renderJobs === undefined ? (
          <span className="flex h-5 shrink-0 items-center">{jobMarks}</span>
        ) : (
          <Button
            variant="ghost"
            size="compact"
            aria-expanded={jobsOpen}
            aria-controls={jobsListId}
            aria-label={`${jobsOpen ? 'Hide' : 'Show'} jobs of ${title}`}
            onClick={(): void => setJobsOpen((open) => !open)}
            data-testid={`github-workflow-run-jobs-${run.runId}`}
          >
            {jobMarks}
          </Button>
        )}
        <span className="flex h-5 shrink-0 items-center pr-1">
          {glyphState === null ? (
            <span className="text-xs fg-tertiary">{status.label}</span>
          ) : (
            <StatusGlyph state={glyphState} size={14} />
          )}
        </span>
        {description === '' ? null : (
          <span id={descriptionId} className={`${REPLAY_BLOCK_CLASS} sr-only`}>
            {description}
          </span>
        )}
        {watcher ? <div className="shrink-0">{watcher}</div> : null}
      </div>
      {jobsOpen && renderJobs !== undefined ? (
        <div id={jobsListId} className="pt-1 pb-2 pl-6 text-xs">
          {renderJobs()}
        </div>
      ) : null}
    </div>
  );
});
