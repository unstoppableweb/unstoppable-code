export const GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES = [
  'requested',
  'queued',
  'pending',
  'waiting',
  'in_progress',
] as const;

export type GitHubWorkflowRunIntermediateStatus =
  (typeof GITHUB_WORKFLOW_RUN_INTERMEDIATE_STATUSES)[number];

export const GITHUB_WORKFLOW_RUN_CONCLUSIONS = [
  'action_required',
  'cancelled',
  'failure',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
  'success',
  'timed_out',
] as const;

export type GitHubWorkflowRunConclusion =
  (typeof GITHUB_WORKFLOW_RUN_CONCLUSIONS)[number];

export const GITHUB_WORKFLOW_JOB_CONCLUSIONS = [
  'action_required',
  'cancelled',
  'failure',
  'neutral',
  'skipped',
  'stale',
  'startup_failure',
  'success',
  'timed_out',
] as const;

export type GitHubWorkflowJobConclusion =
  (typeof GITHUB_WORKFLOW_JOB_CONCLUSIONS)[number];

export type GitHubWorkflowRunState =
  | {
      kind: 'intermediate';
      status: GitHubWorkflowRunIntermediateStatus;
    }
  | {
      kind: 'terminal';
      conclusion: GitHubWorkflowRunConclusion;
    }
  | {
      kind: 'unsupported';
      status: string | null;
      conclusion: string | null;
      terminal: boolean;
    };

export interface GitHubWorkflowRunSnapshot {
  state: GitHubWorkflowRunState;
  runAttempt: number;
  htmlUrl: string;
  workflowName?: string;
  runNumber?: number;
  startedAt?: string;
  definitionSource?: GitHubWorkflowDefinitionSource;
  observedAt: string;
}

export interface GitHubWorkflowDefinitionSource {
  path: string;
  sha: string;
  referenced: Array<{
    repository: string;
    path: string;
    sha: string;
  }>;
}

export interface GitHubWorkflowGraphJob {
  id: string;
  template: string;
  names: string[];
  needs: string[];
  dynamic: boolean;
}

export interface GitHubWorkflowDefinitionGraph {
  sha: string;
  jobs: GitHubWorkflowGraphJob[];
  observedAt: string;
}

export interface GitHubWorkflowJobSnapshot {
  jobId: string;
  name: string;
  status: string;
  conclusion: GitHubWorkflowJobConclusion | null;
  htmlUrl: string;
  createdAt?: string;
  startedAt?: string;
  completedAt?: string;
  observedAt: string;
}

export const MAX_GITHUB_WORKFLOW_GRAPH_JOBS = 200;
export const MAX_GITHUB_WORKFLOW_GRAPH_NAMES = 500;
