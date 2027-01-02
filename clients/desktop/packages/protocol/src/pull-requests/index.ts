export * from './activity';

export type PullRequestCheckStatus =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'neutral'
  | 'none';

export type PullRequestReviewStatus =
  | 'approved'
  | 'changes_requested'
  | 'pending'
  | 'none';

export type PullRequestLifecycleState = 'open' | 'merged' | 'closed' | 'draft';

export interface PullRequestMergeInput {
  state: PullRequestLifecycleState;
  checkStatus: PullRequestCheckStatus;
  reviewStatus: PullRequestReviewStatus;
  hasConflicts: boolean;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  mergeQueue?: { required?: boolean; inQueue?: boolean };
}

export function aggregateCheckStatus(
  statuses: readonly PullRequestCheckStatus[],
): PullRequestCheckStatus {
  if (statuses.includes('failing')) return 'failing';
  if (statuses.includes('pending')) return 'pending';
  if (statuses.includes('passing')) return 'passing';
  if (statuses.includes('neutral')) return 'neutral';
  return 'none';
}

const READY_MERGEABLE_STATES = new Set(['clean', 'has_hooks']);

export function isPrInMergeQueue(
  status: Pick<PullRequestMergeInput, 'state' | 'mergeQueue'>,
): boolean {
  return status.state === 'open' && status.mergeQueue?.inQueue === true;
}

export function isPrReadyToMerge(status: PullRequestMergeInput): boolean {
  if (status.state !== 'open' || status.hasConflicts) {
    return false;
  }
  if (isPrInMergeQueue(status)) {
    return false;
  }

  const hasMergeabilitySignal =
    Object.prototype.hasOwnProperty.call(status, 'mergeable') ||
    Object.prototype.hasOwnProperty.call(status, 'mergeableState');
  const mergeableState = status.mergeableState?.toLowerCase();
  if (mergeableState) {
    if (READY_MERGEABLE_STATES.has(mergeableState)) {
      return true;
    }
    return (
      mergeableState === 'blocked' &&
      status.mergeQueue?.required === true &&
      status.reviewStatus === 'approved' &&
      status.checkStatus === 'passing'
    );
  }

  if (status.mergeable !== undefined && status.mergeable !== null) {
    return (
      status.mergeable &&
      status.reviewStatus === 'approved' &&
      status.checkStatus === 'passing'
    );
  }

  if (hasMergeabilitySignal) {
    return false;
  }

  return status.reviewStatus === 'approved' && status.checkStatus === 'passing';
}

export interface PrContent {
  title: string;
  body: string;
}

export const PR_CONTENT_SYSTEM_PREAMBLE =
  'You generate GitHub pull request titles and bodies from the supplied diff and commit log.';

export const DEFAULT_PR_CONTENT_INSTRUCTIONS =
  "Respect the project's GitHub PR template when creating the pull request title and body. " +
  'Summarize changes concisely with a brief description in the title and a complete ' +
  'but brief summary of individual changes in the body.';

export const PR_CONTENT_RESPONSE_FORMAT_INSTRUCTIONS = [
  'Return exactly one structured object with two fields: `title` and `body`.',
  'The `title` value must be only the pull request title text. Do not use placeholder or label text such as "PR Title and Body", "Title", or "PR Title".',
  'The `body` value must be only the pull request body markdown. Do not include an extra PR title, a "Body" label, or a markdown divider that separates title and body.',
  'Minimal example response: {"title":"Add GitHub PR generation","body":"## Summary\\n- Add generated PR title and body support"}',
].join(' ');

export const PR_CONTENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string' },
    body: { type: 'string' },
  },
  required: ['title', 'body'],
};

export function isPrContent(value: unknown): value is PrContent {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const title: unknown = Reflect.get(value, 'title');
  const body: unknown = Reflect.get(value, 'body');
  return (
    typeof title === 'string' &&
    title.trim().length > 0 &&
    typeof body === 'string'
  );
}

export function resolvePrContentInstructions(options: {
  instructions: string;
  instructionMode: string;
}): string {
  if (options.instructionMode === 'replace') {
    return options.instructions;
  }

  if (options.instructionMode === 'append' && options.instructions) {
    return `${DEFAULT_PR_CONTENT_INSTRUCTIONS}\n\nAdditional instructions:\n${options.instructions}`;
  }

  return DEFAULT_PR_CONTENT_INSTRUCTIONS;
}

export function formatBranchAsTitle(branch: string): string {
  const stripped = branch.replace(
    /^(feat|fix|chore|refactor|docs|test|ci|build|perf|style)\//i,
    '',
  );
  const words = stripped.replace(/[-_/]/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export {
  normalizePullRequestTitleQuery,
  scopePullRequestTitleQuery,
  PullRequestTitleQueryError,
  PR_TITLE_SEARCH_MAX_INPUT_LENGTH,
  PR_TITLE_SEARCH_MAX_QUERY_LENGTH,
} from './title-search';
