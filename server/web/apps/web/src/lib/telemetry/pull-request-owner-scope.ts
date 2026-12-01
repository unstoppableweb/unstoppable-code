import type { SharedResourceOwnerData } from '@/lib/shared-resources/shared-resource-auth';

/**
 * PR identity is `(createdByUserId, prUrl, ownerType, ownerScopeKey)`. The
 * database derives `owner_scope_key` itself (a STORED generated column), so
 * the application never writes it — this helper only reproduces the value for
 * lookups and MUST stay byte-identical to the SQL expression in the
 * `20260911140000_dedupe_pull_requests_by_url_per_owner_scope` migration:
 * `COALESCE(owner_user_id,0)::text || ':' || COALESCE(owner_organization_team_id,0)::text || ':' || COALESCE(owner_organization_id,0)::text`.
 */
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

/**
 * Every string Prisma attached to a P2002 that could name the violated
 * constraint. The classic engine sets `meta.target` (constraint name or
 * column/field list); the Prisma 7 driver adapter sets NO `meta.target` and
 * nests `meta.driverAdapterError.cause.constraint` (`fields`, or from 7.10 the
 * constraint name as `index`) plus the Postgres `originalMessage` naming the
 * constraint. Returns an empty list for anything
 * that is not a P2002.
 */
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

/**
 * Whether an error is a unique violation of the PR identity index
 * `(created_by_user_id, pr_url, owner_type, owner_scope_key)`. Duck-typed on
 * `code === 'P2002'` like the repository's other Prisma error checks and
 * verified against a real Postgres violation in
 * `pull-request-identity.integration.ts`.
 */
export function isPullRequestIdentityConflict(error: unknown): boolean {
  return namesConstraint(error, IDENTITY_TOKENS, PULL_REQUEST_IDENTITY_INDEX);
}

/**
 * Whether an error is a unique violation of the PR STORAGE key
 * `(worktree_id, repo_id, pr_number)`. Raised when a concurrent ingest fills
 * a slot between `upsertPullRequest`'s holder probe and its identity repair
 * (or its create); a second attempt observes the holder and takes the
 * non-repairing path, so `ingestTelemetry` retries once on it too.
 */
export function isPullRequestStorageKeyConflict(error: unknown): boolean {
  return namesConstraint(
    error,
    STORAGE_KEY_TOKENS,
    PULL_REQUEST_STORAGE_KEY_CONSTRAINT,
  );
}
