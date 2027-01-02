import { CHAT_LABEL } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { botTargetName } from '@canopy/protocol/ui-labels';
import {
  GITHUB_WORKFLOW_JOB_CONCLUSIONS,
  GITHUB_WORKFLOW_RUN_CONCLUSIONS,
  GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES,
  getModelDisplayName,
  type AppAdvisorWatcherDestination,
  type AppAdvisorWatcherOwnerDelegate,
  type AppAdvisorWatcherStatus,
  type AppAdvisorWatcherSummary,
  type AppAdvisorWatcherTarget,
  type AppAdvisorWatcherTriggerType,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_WATCHER_CATALOG,
  type AppAdvisorWatcherCatalogEntry,
} from '@canopy/desktop-shared/lib/app-advisor-watchers';
import { PR_MERGE_QUEUE_KNOWN_PHASES } from '@canopy/desktop-shared/lib/pr-merge-queue';
import type { GitHubPullRequestNotificationSelection } from '@canopy/desktop-shared/types/github-watchers';
import { getHookTriggerDisplayName } from '@canopy/desktop-shared/hooks';

const UNKNOWN_WORKSPACE = 'Unknown project';
const UNKNOWN_WORKTREE = 'Unknown branch';
const UNKNOWN_CHAT = 'Untitled chat';
const UNKNOWN_PIPELINE = 'Workflow';
const UNKNOWN_PROJECT = 'Standalone chat';

const TRIGGER_TITLE_FALLBACKS: Partial<
  Record<AppAdvisorWatcherTriggerType, string>
> = {
  github_workflow_runs_changed: 'GitHub workflow runs changed',
};

export function triggerTitle(trigger: AppAdvisorWatcherTriggerType): string {
  const entry: AppAdvisorWatcherCatalogEntry | undefined =
    APP_ADVISOR_WATCHER_CATALOG.find((row) => row.trigger === trigger);
  return entry?.title ?? TRIGGER_TITLE_FALLBACKS[trigger] ?? trigger;
}

export function watcherStatusLabel(status: AppAdvisorWatcherStatus): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'delivery_failed':
      return 'Delivery failed';
    case 'firing':
      return 'Firing';
    case 'fired':
      return 'Fired';
    default:
      return status;
  }
}

export function watcherStatusLabelWithFailure(
  watcher: Pick<AppAdvisorWatcherSummary, 'status' | 'failureKind' | 'waiting'>,
): string {
  if (watcher.failureKind === 'source') return 'Source unavailable';
  if (watcher.failureKind === 'delivery') return 'Delivery failed';
  if (watcher.waiting) return 'Delivery not confirmed';
  return watcherStatusLabel(watcher.status);
}

function providerDisplay(target: AppAdvisorWatcherTarget): string | null {
  if (target.kind === 'scheduled_wakeup' || target.kind === 'command_watch')
    return null;
  if (
    target.kind === 'worktree_pipeline' ||
    target.kind === 'worktree_hook' ||
    target.kind === 'worktree_chat_scope' ||
    target.kind === 'standalone_chat_project' ||
    target.kind === 'automation' ||
    target.kind === 'github_workflow_runs' ||
    target.kind === 'github_pull_requests'
  ) {
    return null;
  }
  const provider =
    target.providerType === 'claude'
      ? 'Claude'
      : target.providerType === 'codex'
        ? 'Codex'
        : target.providerType === 'ollama'
          ? 'Ollama'
          : null;
  const model = target.model ? getModelDisplayName(target.model) : null;
  if (provider && model) return `${provider} · ${model}`;
  return provider ?? model;
}

function terminalStatusDisplay(target: AppAdvisorWatcherTarget): string | null {
  if (target.kind !== 'worktree_pipeline') return null;
  const statuses = target.terminalStatuses?.length
    ? target.terminalStatuses
    : ['success', 'failure', 'cancelled'];
  return statuses
    .map((status) =>
      status === 'success'
        ? 'Success'
        : status === 'failure'
          ? 'Failure'
          : 'Cancelled',
    )
    .join(', ');
}

export interface WatcherTargetDisplay {
  title: string;
  subtitle: string;
  details: Array<{ label: string; value: string }>;
}

export interface GitHubWatcherSampleRun {
  repository: string;
  runId: string;
  runAttempt: number;
  requestedAttempt?: number;
  workflowName?: string;
  runNumber?: number;
}

export interface GitHubWatcherTargetDisplay {
  subtitle: string;
  filters: Array<{ label: string; value: string }>;
  sample: GitHubWatcherSampleRun[];
  totalCount: number;
  repositoryCount: number;
}

const MAX_GITHUB_SAMPLE_RUNS = 5;

function isAnySelection<T extends string>(
  selected: readonly T[],
  all: readonly T[],
): boolean {
  return (
    selected.length === all.length &&
    all.every((value) => selected.includes(value))
  );
}

export function githubWatcherTargetDisplay(
  target: AppAdvisorWatcherTarget,
): GitHubWatcherTargetDisplay | null {
  if (target.kind !== 'github_workflow_runs') return null;

  const totalCount = target.items.length;
  const repositories =
    target.display.repositories.length > 0
      ? target.display.repositories
      : Array.from(new Set(target.items.map((item) => item.repository)));
  const repositoryCount = repositories.length;

  const runWord = totalCount === 1 ? 'workflow run' : 'workflow runs';
  const subtitle =
    repositoryCount <= 1
      ? `${totalCount} ${runWord} in ${repositories[0] ?? 'an unknown repository'}`
      : `${totalCount} ${runWord} in ${repositoryCount} repositories`;

  const filters: Array<{ label: string; value: string }> = [];
  if (target.notifyOn.statuses.length > 0) {
    filters.push({
      label: 'Intermediate',
      value: isAnySelection(
        target.notifyOn.statuses,
        GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES,
      )
        ? 'any'
        : target.notifyOn.statuses.join(', '),
    });
  }
  if (target.notifyOn.conclusions.length > 0) {
    filters.push({
      label: 'Terminal',
      value: isAnySelection(
        target.notifyOn.conclusions,
        GITHUB_WORKFLOW_RUN_CONCLUSIONS,
      )
        ? 'any'
        : target.notifyOn.conclusions.join(', '),
    });
  }
  const jobConclusions = target.notifyOn.jobConclusions ?? [];
  if (jobConclusions.length > 0) {
    filters.push({
      label: 'Jobs completed',
      value: isAnySelection(jobConclusions, GITHUB_WORKFLOW_JOB_CONCLUSIONS)
        ? 'any'
        : jobConclusions.join(', '),
    });
  }

  return {
    subtitle,
    filters,
    sample: target.display.sample
      .slice(0, MAX_GITHUB_SAMPLE_RUNS)
      .map((sample): GitHubWatcherSampleRun => {
        const selected = target.items.find(
          (item) =>
            item.repository === sample.repository &&
            item.runId === sample.runId &&
            (item.requestedAttempt === undefined ||
              item.requestedAttempt === sample.runAttempt),
        );
        return {
          ...sample,
          ...(selected?.requestedAttempt
            ? { requestedAttempt: selected.requestedAttempt }
            : {}),
        };
      }),
    totalCount,
    repositoryCount,
  };
}

export function formatGitHubRunSampleLabel(
  run: GitHubWatcherSampleRun,
): string {
  const workflowName = run.workflowName?.trim();
  const runRef = run.runNumber != null ? `#${run.runNumber}` : `#${run.runId}`;
  const lead = workflowName ? `${workflowName} ${runRef}` : `Run ${runRef}`;
  const attempt =
    run.runAttempt > 1 || run.requestedAttempt !== undefined
      ? ` · attempt ${run.runAttempt}`
      : '';
  return `${lead} · ${run.repository}${attempt}`;
}

export function githubRunSampleOverflow(
  display: GitHubWatcherTargetDisplay,
  shownCount: number,
): number {
  return Math.max(0, display.totalCount - shownCount);
}

function mergeQueuePhaseLabel(phase: string): string {
  return phase.replace(/_/g, ' ');
}

function isAnyMergeQueuePhase(
  notifyOn: GitHubPullRequestNotificationSelection,
): boolean {
  return isAnySelection(notifyOn.queuePhases, PR_MERGE_QUEUE_KNOWN_PHASES);
}

function githubPullRequestQueueSuffix(
  notifyOn: GitHubPullRequestNotificationSelection | undefined,
): string {
  if (!notifyOn) return '';
  const options = [
    ...(notifyOn.queueEntered ? ['queue entry'] : []),
    ...(isAnyMergeQueuePhase(notifyOn)
      ? ['any queue phase']
      : notifyOn.queuePhases.map(mergeQueuePhaseLabel)),
  ];
  return options.length > 0 ? ` · also ${options.join(', ')}` : '';
}

function githubPullRequestQueueDetails(
  notifyOn: GitHubPullRequestNotificationSelection | undefined,
): Array<{ label: string; value: string }> {
  if (!notifyOn) return [];
  const details: Array<{ label: string; value: string }> = [];
  if (notifyOn.queueEntered) {
    details.push({ label: 'Queue entry', value: 'Entered or re-entered' });
  }
  if (notifyOn.queuePhases.length > 0) {
    details.push({
      label: 'Queue phases',
      value: isAnyMergeQueuePhase(notifyOn)
        ? 'any'
        : notifyOn.queuePhases.map(mergeQueuePhaseLabel).join(', '),
    });
  }
  return details;
}

function githubPullRequestTargetDisplay(
  target: Extract<AppAdvisorWatcherTarget, { kind: 'github_pull_requests' }>,
): WatcherTargetDisplay {
  const references = target.items.map(
    (item) => `${item.repository}#${item.number}`,
  );
  const shown = references.slice(0, MAX_GITHUB_SAMPLE_RUNS);
  const overflow = references.length - shown.length;
  const [first] = target.items;
  const firstTitle = first
    ? target.display.sample
        .find(
          (sample) =>
            sample.repository === first.repository &&
            sample.number === first.number,
        )
        ?.title?.trim()
    : undefined;
  const single = references.length === 1;
  const repositories = Array.from(
    new Set(target.items.map((item) => item.repository)),
  );
  const where =
    repositories.length === 1
      ? `in ${repositories[0]}`
      : `in ${repositories.length} repositories`;
  return {
    title: single ? references[0] : `${references.length} pull requests`,
    subtitle: `${
      single
        ? firstTitle || 'Merged, closed, or removed from the queue'
        : `${where} · merged, closed, or removed from the queue`
    }${githubPullRequestQueueSuffix(target.notifyOn)}`,
    details: [
      {
        label: 'Notifies on',
        value:
          'Merged, closed without merging, or removed from the merge queue',
      },
      ...githubPullRequestQueueDetails(target.notifyOn),
      ...(single
        ? []
        : [
            {
              label: 'Pull requests',
              value: `${shown.join(', ')}${overflow > 0 ? ` +${overflow} more` : ''}`,
            },
          ]),
    ],
  };
}

export function watcherTargetDisplay(
  target: AppAdvisorWatcherTarget,
): WatcherTargetDisplay {
  if (target.kind === 'scheduled_wakeup')
    return {
      title: 'Scheduled wakeup',
      subtitle: new Date(target.scheduledFor).toLocaleString(),
      details: [{ label: 'Delay', value: `${target.delaySeconds} seconds` }],
    };
  if (target.kind === 'command_watch')
    return {
      title: target.command,
      subtitle: `Every ${target.intervalSeconds}s · up to ${target.maxAttempts} attempts`,
      details: [
        { label: 'Directory', value: target.cwd },
        { label: 'Attempt timeout', value: '60 seconds' },
      ],
    };
  if (target.kind === 'github_workflow_runs') {
    const github = githubWatcherTargetDisplay(target);
    return {
      title: 'GitHub workflow runs',
      subtitle: github?.subtitle ?? '',
      details: github?.filters ?? [],
    };
  }

  if (target.kind === 'github_pull_requests') {
    return githubPullRequestTargetDisplay(target);
  }

  if (target.kind === 'worktree_chat') {
    const workspace = target.workspaceName?.trim() || UNKNOWN_WORKSPACE;
    const branch = target.worktreeBranchName?.trim() || UNKNOWN_WORKTREE;
    const chat = target.chatTitle?.trim() || UNKNOWN_CHAT;
    const provider = providerDisplay(target);
    return {
      title: chat,
      subtitle: `${workspace} / ${branch}`,
      details: [
        { label: 'Project', value: workspace },
        { label: 'Branch', value: branch },
        { label: `${CHAT_LABEL} tab`, value: chat },
        ...(target.chatDescription?.trim()
          ? [{ label: 'Description', value: target.chatDescription.trim() }]
          : []),
        ...(provider ? [{ label: 'Provider', value: provider }] : []),
      ],
    };
  }

  if (target.kind === 'standalone_chat') {
    const project = target.projectName?.trim() || UNKNOWN_PROJECT;
    const chat = target.chatTitle?.trim() || UNKNOWN_CHAT;
    const provider = providerDisplay(target);
    return {
      title: chat,
      subtitle: project,
      details: [
        { label: 'Project', value: project },
        { label: `${CHAT_LABEL} tab`, value: chat },
        ...(target.chatDescription?.trim()
          ? [{ label: 'Description', value: target.chatDescription.trim() }]
          : []),
        ...(provider ? [{ label: 'Provider', value: provider }] : []),
      ],
    };
  }

  if (target.kind === 'worktree_chat_scope') {
    const workspace = target.workspaceName?.trim() || UNKNOWN_WORKSPACE;
    const branch = target.worktreeBranchName?.trim() || UNKNOWN_WORKTREE;
    return {
      title: branch,
      subtitle: workspace,
      details: [
        { label: 'Project', value: workspace },
        { label: 'Branch', value: branch },
        { label: 'Scope', value: 'New chats in this worktree' },
      ],
    };
  }

  if (target.kind === 'standalone_chat_project') {
    const project = target.projectName?.trim() || UNKNOWN_PROJECT;
    return {
      title: project,
      subtitle: 'Standalone chat project',
      details: [
        { label: 'Project', value: project },
        { label: 'Scope', value: 'New chats in this project' },
      ],
    };
  }

  if (target.kind === 'automation') {
    const automation = target.automationName?.trim() || target.automationId;
    return {
      title: automation,
      subtitle: 'Scheduled run',
      details: [
        { label: 'Schedule', value: automation },
        { label: 'Schedule id', value: target.automationId },
        {
          label: 'Scope',
          value: 'Next run outcome, including its dispatched work',
        },
      ],
    };
  }

  if (target.kind === 'worktree_hook') {
    const workspace = target.workspaceName?.trim() || UNKNOWN_WORKSPACE;
    const branch = target.worktreeBranchName?.trim() || UNKNOWN_WORKTREE;
    const hook =
      target.hookLabel?.trim() || getHookTriggerDisplayName(target.triggerName);
    return {
      title: hook,
      subtitle: `${workspace} / ${branch}`,
      details: [
        { label: 'Project', value: workspace },
        { label: 'Branch', value: branch },
        {
          label: 'Hook trigger',
          value: getHookTriggerDisplayName(target.triggerName),
        },
        { label: 'Trigger key', value: target.triggerName },
        ...(target.hookKey
          ? [{ label: 'Hook key', value: target.hookKey }]
          : []),
        ...(target.scope ? [{ label: 'Scope', value: target.scope }] : []),
        ...(target.repoId
          ? [{ label: 'Repo', value: target.repoName ?? target.repoId }]
          : []),
      ],
    };
  }

  const workspace = target.workspaceName?.trim() || UNKNOWN_WORKSPACE;
  const branch = target.worktreeBranchName?.trim() || UNKNOWN_WORKTREE;
  const pipeline = target.pipelineName?.trim() || UNKNOWN_PIPELINE;
  const statuses = terminalStatusDisplay(target);
  return {
    title: pipeline,
    subtitle: `${workspace} / ${branch}`,
    details: [
      { label: 'Project', value: workspace },
      { label: 'Branch', value: branch },
      { label: 'Workflow', value: pipeline },
      ...(target.pipelineDescription?.trim()
        ? [{ label: 'Description', value: target.pipelineDescription.trim() }]
        : []),
      {
        label: 'Scope',
        value: target.executionId
          ? 'Current execution'
          : 'Future matching runs',
      },
      ...(statuses ? [{ label: 'Terminal states', value: statuses }] : []),
    ],
  };
}

export function localWatcherProgressLabel(
  watcher: AppAdvisorWatcherSummary,
): string | undefined {
  const progress = watcher.localProgress;
  if (!progress) return undefined;
  if (progress.outcome) {
    const reason = progress.reason;
    let reasonLabel: string;
    if (reason?.startsWith('capture_error:'))
      reasonLabel = 'Could not capture command output';
    else if (reason?.startsWith('recovery_error:'))
      reasonLabel = 'Could not recover command result';
    else if (reason?.startsWith('spawn_error:'))
      reasonLabel = 'Could not start command';
    else {
      reasonLabel =
        {
          scheduled_wakeup: 'Wakeup time reached',
          execution_scope_unavailable: 'Worktree no longer available',
          interrupted: 'Interrupted during restart',
          exit_zero: 'Command succeeded',
          max_attempts: 'Maximum attempts reached',
          exit_status: 'Command exited with an error',
          output_limit: 'Output limit reached',
          signal: 'Command stopped by a signal',
          timeout: 'Attempt timed out',
          cancelled: 'Cancelled',
        }[reason ?? ''] ??
        (progress.outcome === 'success'
          ? 'Completed'
          : 'Command did not complete');
    }
    return `${progress.outcome === 'success' ? 'Succeeded' : 'Failed'} · ${reasonLabel}`;
  }
  return `${watcher.target.kind === 'command_watch' ? `${progress.attempts} / ${watcher.target.maxAttempts} attempts · Next: ` : 'Wakeup: '}${new Date(progress.nextAttemptAt).toLocaleString()}`;
}

export type WatcherChatTabsLookup = Readonly<
  Record<
    string,
    { readonly tabs: ReadonlyArray<{ id: string; title?: string }> } | undefined
  >
>;

export function liveWatcherDestinationTitle(
  worktreeChats: WatcherChatTabsLookup,
  destination: AppAdvisorWatcherDestination,
): string | undefined {
  return (
    worktreeChats[`${destination.projectId}/${destination.worktreeId}`]?.tabs
      .find((tab) => tab.id === destination.chatId)
      ?.title?.trim() || undefined
  );
}

export function watcherDestinationDisplay(
  destination: AppAdvisorWatcherDestination,
  liveTitle: string | undefined,
  botName: (botId: string) => string | undefined,
): string {
  const title = liveTitle?.trim() || destination.chatTitle?.trim();
  if (title) return title;
  const botId = botIdForProjectId(destination.projectId);
  if (botId === null) return UNKNOWN_CHAT;
  return botId === APP_ADVISOR_BOT_ID
    ? botTargetName(botId, botName)
    : (botName(botId) ?? 'A Bot');
}

export function watcherOwnerDelegateDisplay(
  owner: AppAdvisorWatcherOwnerDelegate,
): { name: string; detail?: string } {
  return {
    name: owner.description?.trim() || 'Unnamed delegate',
    ...(owner.depth !== undefined ? { detail: `depth ${owner.depth}` } : {}),
  };
}

export function isAppAdvisorDestination(
  destination: AppAdvisorWatcherDestination,
): boolean {
  return isBotProjectId(destination.projectId);
}
