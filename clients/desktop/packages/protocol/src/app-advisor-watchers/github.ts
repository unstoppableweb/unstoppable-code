import type { PrMergeQueueKnownPhase, PrMergeQueuePhase } from './merge-queue';

import type {
  GitHubWorkflowRunIntermediateStatus,
  GitHubWorkflowRunConclusion,
  GitHubWorkflowJobConclusion,
  GitHubWorkflowRunState,
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowJobSnapshot,
} from '../github-workflows';

export interface GitHubWorkflowRunWatchProgress {
  repository: string;
  runId: string;
  runAttempt: number;
  requestedAttempt?: number;
  workflowName?: string;
  runNumber?: number;
  htmlUrl: string;
  state: GitHubWorkflowRunState;
  startedAt?: string;
  observedAt: string;
  settledAt?: string;
  jobs?: GitHubWorkflowJobSnapshot[];
  definition?: GitHubWorkflowDefinitionGraph;
}

export interface GitHubWorkflowRunTransition {
  repository: string;
  runId: string;
  workflowName?: string;
  runNumber?: number;
  runAttempt: number;
  previous: GitHubWorkflowRunState;
  current: GitHubWorkflowRunState;
  url: string;
}

export interface GitHubWorkflowJobCompletedEvent {
  kind: 'workflow_job_completed';
  repository: string;
  runId: string;
  workflowName?: string;
  runNumber?: number;
  runAttempt: number;
  job: {
    id: string;
    name: string;
    conclusion: GitHubWorkflowJobConclusion;
    url: string;
  };
}

export type GitHubWorkflowWatcherEvent =
  | ({ kind: 'workflow_run_transition' } & GitHubWorkflowRunTransition)
  | GitHubWorkflowJobCompletedEvent;

export type GitHubWorkflowWatcherEventKind = GitHubWorkflowWatcherEvent['kind'];

export type GitHubWorkflowRunReference = string | number;

export type GitHubNumericIdInput = string | number;

export type GitHubWorkflowRunInput =
  | GitHubWorkflowRunReference
  | {
      kind: 'workflow_run';
      target: GitHubWorkflowRunReference;
      repository?: string;
      runAttempt?: number;
    }
  | {
      kind: 'workflow_run';
      repository?: string;
      runId: GitHubNumericIdInput;
      runAttempt?: number;
    };

export type GitHubWorkflowRunTarget = {
  kind: 'workflow_run';
  repository: string;
  runId: string;
  requestedAttempt?: number;
};

export type GitHubWatchItem = GitHubWorkflowRunTarget;

export type GitHubWatchSelection<T extends string> = 'any' | readonly T[];

export interface GitHubWorkflowRunNotificationSelection {
  run?: {
    statuses?: GitHubWatchSelection<GitHubWorkflowRunIntermediateStatus>;
    conclusions?: GitHubWatchSelection<GitHubWorkflowRunConclusion>;
  };
  jobs?: {
    conclusions: GitHubWatchSelection<GitHubWorkflowJobConclusion>;
  };
  statuses?: GitHubWatchSelection<GitHubWorkflowRunIntermediateStatus>;
  conclusions?: GitHubWatchSelection<GitHubWorkflowRunConclusion>;
}

export type GitHubPullRequestInput =
  | { kind: 'pull_request'; target: string }
  | {
      kind: 'pull_request';
      repository?: string;
      number: GitHubNumericIdInput;
    };

export type GitHubPullRequestTarget = {
  kind: 'pull_request';
  repository: string;
  number: number;
};

export type GitHubPullRequestState = 'open' | 'closed' | 'merged';

export interface GitHubPullRequestSnapshot {
  state: GitHubPullRequestState;
  url: string;
  title?: string;
  additions?: number;
  deletions?: number;
  baseRefName: string;
  headSha: string;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  closedAt: string | null;
  queue: {
    entryId: string | null;
    enqueuedAt: string | null;
    phase: PrMergeQueuePhase;
    position: number | null;
  } | null;
  observedAt: string;
}

export interface GitHubPullRequestWatchProgress {
  repository: string;
  number: number;
  url: string;
  title?: string;
  additions?: number;
  deletions?: number;
  state: GitHubPullRequestState;
  baseRefName: string;
  queue: { phase: PrMergeQueuePhase; position: number | null } | null;
  observedAt: string;
  settledAt?: string;
}

interface GitHubPullRequestEventIdentity {
  repository: string;
  number: number;
  url: string;
  baseBranch: string;
  headSha: string;
}

export type GitHubPullRequestWatcherEvent =
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_merged';
      mergedAt: string;
      mergeCommitSha: string | null;
    })
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_closed';
      closedAt: string;
    })
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_queue_removed';
      removedAt: string | null;
      reason: string | null;
      evidence: 'timeline' | 'entry_changed' | 'membership';
      requeued: boolean;
      removals?: number;
    })
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_queue_entered';
      enqueuedAt: string | null;
      phase: PrMergeQueuePhase;
      position: number | null;
      reentry: boolean;
    })
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_queue_phase_changed';
      previousPhase: PrMergeQueuePhase;
      phase: PrMergeQueuePhase;
      position: number | null;
    })
  | (GitHubPullRequestEventIdentity & {
      kind: 'pull_request_queue_history_incomplete';
      since: string;
      observedAt: string;
    });

export type GitHubPullRequestWatcherEventKind =
  GitHubPullRequestWatcherEvent['kind'];

export type GitHubPullRequestSetupOutcome = {
  index: number;
  repository: string;
  number: number;
  url: string;
} & (
  | { outcome: 'watching' }
  | {
      outcome: 'merged';
      mergedAt: string;
      mergeCommitSha: string | null;
      baseBranch: string;
    }
  | { outcome: 'closed'; closedAt: string }
);

export interface GitHubPullRequestQueueNotificationSelection {
  entered?: boolean;
  phases?: GitHubWatchSelection<PrMergeQueueKnownPhase>;
}

export interface GitHubPullRequestNotificationSelection {
  queueEntered: boolean;
  queuePhases: PrMergeQueueKnownPhase[];
}

export interface WatchGitHubItemsInput {
  items: Array<GitHubWorkflowRunInput | GitHubPullRequestInput>;
  repository?: string;
  notifyOn?: GitHubWorkflowRunNotificationSelection & {
    queue?: GitHubPullRequestQueueNotificationSelection;
  };
  label?: string;
  followUpInstruction?: string;
  allowDuplicate?: boolean;
}

export type WatchGitHubItemsErrorCode =
  | 'invalid_input'
  | 'invalid_reference'
  | 'repository_required'
  | 'reference_conflict'
  | 'duplicate_item'
  | 'not_authenticated'
  | 'not_found_or_inaccessible'
  | 'already_terminal'
  | 'capacity_exceeded'
  | 'github_unavailable'
  | 'internal_error';

export type WatchGitHubItemsResult =
  | {
      ok: true;
      status: 'created' | 'deduped';
      watcherId: string;
      itemCount: number;
      events: Array<
        GitHubWorkflowWatcherEventKind | GitHubPullRequestWatcherEventKind
      >;
      items?: GitHubPullRequestSetupOutcome[];
    }
  | {
      ok: true;
      status: 'not_created';
      itemCount: 0;
      events: [];
      items: GitHubPullRequestSetupOutcome[];
    }
  | {
      ok: false;
      code: WatchGitHubItemsErrorCode;
      message: string;
      itemIndex?: number;
      field?: 'items' | 'repository' | 'notifyOn';
    };

export interface GitHubWorkflowRunFiredContext {
  watcherId: string;
  eventId: string;
  trigger: 'github_workflow_runs_changed';
  observedAt: string;
  events: GitHubWorkflowWatcherEvent[];
  progress: {
    total: number;
    settled: number;
    active: number;
  };
  followUpInstruction?: string;
}

export interface GitHubPullRequestFiredContext {
  watcherId: string;
  eventId: string;
  trigger: 'github_pull_requests_changed';
  observedAt: string;
  events: GitHubPullRequestWatcherEvent[];
  progress: {
    total: number;
    settled: number;
    active: number;
  };
  followUpInstruction?: string;
}
