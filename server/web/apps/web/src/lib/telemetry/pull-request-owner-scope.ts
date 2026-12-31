import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';

export function pullRequestOwnerScopeKey(
  ownerData: Pick<
    SharedResourceOwnerData,
    'ownerUserId' | 'ownerOrganizationTeamId' | 'ownerOrganizationId'
  >,
): string {
  return `${ownerData.ownerUserId ?? 0}:${ownerData.ownerOrganizationTeamId ?? 0}:${ownerData.ownerOrganizationId ?? 0}`;
}

export const PULL_REQUEST_IDENTITY_INDEX = 'wt_pr_creator_url_scope_key';
export const PULL_REQUEST_STORAGE_KEY_CONSTRAINT =
  'worktree_pull_requests_worktree_id_repo_id_pr_number_key';

const IDENTITY_TOKENS: ReadonlySet<string> = new Set([
  PULL_REQUEST_IDENTITY_INDEX,
  'owner_scope_key',
  'ownerScopeKey',
]);
const STORAGE_KEY_TOKENS: ReadonlySet<string> = new Set([
  PULL_REQUEST_STORAGE_KEY_CONSTRAINT,
  'pr_number',
  'prNumber',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function uniqueViolationTokens(error: unknown): {
  tokens: string[];
  messages: string[];
} {
  if (!isRecord(error) || error.code !== 'P2002') {
    return { tokens: [], messages: [] };
  }
  const meta = isRecord(error.meta) ? error.meta : {};
  const adapterError = isRecord(meta.driverAdapterError)
    ? meta.driverAdapterError
    : {};
  const cause = isRecord(adapterError.cause) ? adapterError.cause : {};
  const constraint = isRecord(cause.constraint) ? cause.constraint : {};
  const tokens: string[] = [];
  const messages: string[] = [];
  for (const candidate of [meta.target, constraint.fields, constraint.index]) {
    if (typeof candidate === 'string') {
      tokens.push(candidate);
    } else if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        if (typeof entry === 'string') tokens.push(entry);
      }
    }
  }
  if (typeof cause.originalMessage === 'string') {
    messages.push(cause.originalMessage);
  }
  return { tokens, messages };
}

function namesConstraint(
  error: unknown,
  tokenSet: ReadonlySet<string>,
  constraintName: string,
): boolean {
  const { tokens, messages } = uniqueViolationTokens(error);
  return (
    tokens.some((token) => tokenSet.has(token)) ||
    messages.some((message) => message.includes(constraintName))
  );
}

export function isPullRequestIdentityConflict(error: unknown): boolean {
  return namesConstraint(error, IDENTITY_TOKENS, PULL_REQUEST_IDENTITY_INDEX);
}

export function isPullRequestStorageKeyConflict(error: unknown): boolean {
  return namesConstraint(
    error,
    STORAGE_KEY_TOKENS,
    PULL_REQUEST_STORAGE_KEY_CONSTRAINT,
  );
}
