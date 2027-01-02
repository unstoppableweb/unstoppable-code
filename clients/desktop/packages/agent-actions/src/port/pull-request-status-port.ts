import type { AgentActionCall } from '../surface/family';

export interface AgentPullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

export interface AgentPullRequestChecksSummary {
  state: 'success' | 'failure' | 'pending' | 'none';
  total: number;
  passed: number;
  failed: number;
  pending: number;
  failedNames: string[];
  available: boolean;
}

export interface AgentPullRequestStatus {
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  headRepository: string | null;
  mergeable: 'mergeable' | 'conflicting' | 'unknown';
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
  checks: AgentPullRequestChecksSummary;
  mergeQueue: { inQueue: boolean; position: number | null };
  fetchedAt: string;
}

export type AgentPullRequestStatusFailureCode =
  | 'invalid_input'
  | 'invalid_reference'
  | 'rate_limited'
  | 'not_found'
  | 'permission_denied'
  | 'not_authenticated'
  | 'unavailable';

export class AgentPullRequestStatusError extends Error {
  readonly code: AgentPullRequestStatusFailureCode;
  readonly retryAt: Date | undefined;
  constructor(
    code: AgentPullRequestStatusFailureCode,
    message: string,
    options: { retryAt?: Date } = {},
  ) {
    super(message);
    this.name = 'AgentPullRequestStatusError';
    this.code = code;
    this.retryAt = options.retryAt;
  }
}

export interface AgentPullRequestStatusPort<H> {
  read(
    ref: AgentPullRequestRef,
    call: AgentActionCall<H>,
  ): Promise<AgentPullRequestStatus>;
}
