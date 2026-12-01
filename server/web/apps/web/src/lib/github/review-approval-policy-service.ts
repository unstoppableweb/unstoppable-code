// ---------------------------------------------------------------------------
// Code review approval policy service: one implementation for both owners (an
// organization and a person), behind the `canopy-github-app-reviews` flag.
// The three policy routes call it. The review publisher reads the effective
// policy from `review-approval-policy-store.ts`, which this service shares, so
// it never loads the repository picker or the account graph.
//
// Authorization branches only on the owner:
// - organization: any member reads; owners and admins
//   (`canEditOrgEnforcedSettings`) update and list repositories. A non-member
//   gets the same refusal as an unknown organization, and a Personal
//   organization is refused as unknown too.
// - personal: the caller is the owner. Repositories come only from the
//   caller's usable installation target on their own GitHub account.
//
// A stored policy is bound to the GitHub account it was set for
// (`boundGitHubAccount`); a mismatch reads as the default policy, so a
// reconnect to another installation or account never carries approvals over.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  DEFAULT_REVIEW_APPROVAL_POLICY,
  REVIEW_APPROVAL_MAX_REPOSITORIES,
  type GitHubRepositoryPickerPage,
  type ReviewApprovalOwner,
  type ReviewApprovalPolicy,
  type ReviewApprovalPolicyReadResult,
  type ReviewApprovalPolicyUpdateInput,
  type ReviewApprovalRepository,
} from '@canopy/protocol/settings';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { prisma } from '@/lib/prisma';
import {
  getInstallationRepository,
  type GitHubVerifiedInstallationRepository,
} from '@/lib/github/app-client';
import { isGitHubAppReviewsEnabledFor } from '@/lib/feature-flags/github-app-reviews';
import {
  listInstallationRepositoryPickerPage,
  mapGitHubError,
} from '@/lib/teams/github-repository-picker-service';
import { assertNotPersonalOrganization } from '@/lib/teams/personal-organization';
import { canEditOrgEnforcedSettings } from '@/lib/teams/team-permissions';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import { installationIdNumber } from './review-installations';
import {
  effectivePolicy,
  loadPersonalReviewConnection,
  loadPolicyRow,
  POLICY_ROW_SELECT,
  policyFromRow,
} from './review-approval-policy-store';

export {
  loadEffectiveReviewApprovalPolicy,
  loadPersonalReviewConnection,
} from './review-approval-policy-store';

/** The signed-in caller, as the session resolves them. */
export type ReviewApprovalPolicyActor = BrowserFeatureFlagUser & { id: number };

/** Client-visible refusals (docs/ux-writing.md). */
export const REVIEW_APPROVAL_POLICY_ERROR_COPY = {
  unavailable: "Code review approvals aren't available for this account.",
  notConnected: 'Connect GitHub first.',
  invalidRepository:
    "Couldn't use one of the selected repositories. Refresh the list and try again.",
  notAdmin:
    'Only organization owners and admins can change code review approvals.',
} as const;

export interface ReviewApprovalPolicyDeps {
  flagEnabled: (user: BrowserFeatureFlagUser) => Promise<boolean>;
  getInstallationRepository: (
    installationId: number,
    providerRepoId: number,
  ) => Promise<GitHubVerifiedInstallationRepository | null>;
  listPickerPage: (
    installationId: number,
    options: { cursor?: string; query?: string },
  ) => Promise<GitHubRepositoryPickerPage>;
}

const PRODUCTION_DEPS: ReviewApprovalPolicyDeps = {
  flagEnabled: isGitHubAppReviewsEnabledFor,
  getInstallationRepository,
  listPickerPage: listInstallationRepositoryPickerPage,
};

function withDeps(
  deps: Partial<ReviewApprovalPolicyDeps> | undefined,
): ReviewApprovalPolicyDeps {
  return { ...PRODUCTION_DEPS, ...deps };
}

/** Repository lookups in flight at once when validating new ids. */
const REPOSITORY_LOOKUP_CONCURRENCY = 5;

/** Where a policy row lives, and what the owner's GitHub side looks like now. */
interface ResolvedPolicyOwner {
  kind: 'organization' | 'personal';
  where: { organizationId: number } | { userId: number };
  /**
   * The current GitHub account the policy binds to (org installation id or
   * the person's GitHub account id), or `null` when not connected.
   */
  bound: string | null;
  scopeLabel: string | null;
  /** The installation repositories come from; `null` when there is none. */
  installationId: number | null;
  /** Personal scope: the GitHub account repositories must belong to. */
  personalAccountId: string | null;
  canUpdate: boolean;
}

async function resolveOrganizationOwner(
  actor: ReviewApprovalPolicyActor,
  organizationId: string,
): Promise<ResolvedPolicyOwner> {
  const membership = await requireMembership(actor.id, organizationId);
  assertNotPersonalOrganization(membership);
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId: membership.orgId },
    select: { installationId: true, status: true, accountLogin: true },
  });
  const active = connection !== null && connection.status === 'ACTIVE';
  return {
    kind: 'organization',
    where: { organizationId: membership.orgId },
    bound: active ? String(connection.installationId) : null,
    scopeLabel: active ? (connection.accountLogin ?? null) : null,
    installationId: active ? connection.installationId : null,
    personalAccountId: null,
    canUpdate: canEditOrgEnforcedSettings(membership.role),
  };
}

async function resolvePersonalOwner(
  actor: ReviewApprovalPolicyActor,
): Promise<ResolvedPolicyOwner> {
  const connection = await loadPersonalReviewConnection(actor.id);
  const own =
    connection?.targets.find(
      (target) =>
        target.accountType === 'USER' &&
        target.accountId === connection.githubAccountId,
    ) ?? null;
  return {
    kind: 'personal',
    where: { userId: actor.id },
    bound: connection?.githubAccountId ?? null,
    scopeLabel: connection?.githubLogin ?? null,
    installationId:
      own === null ? null : installationIdNumber(own.installationId),
    personalAccountId: connection?.githubAccountId ?? null,
    canUpdate: true,
  };
}

function resolveOwner(
  actor: ReviewApprovalPolicyActor,
  owner: ReviewApprovalOwner,
): Promise<ResolvedPolicyOwner> {
  return owner.kind === 'organization'
    ? resolveOrganizationOwner(actor, owner.organizationId)
    : resolvePersonalOwner(actor);
}

function unavailable(): TeamServiceError {
  return new TeamServiceError(
    409,
    REVIEW_APPROVAL_POLICY_ERROR_COPY.unavailable,
    {
      code: 'unavailable',
    },
  );
}

function notConnected(): TeamServiceError {
  return new TeamServiceError(
    409,
    REVIEW_APPROVAL_POLICY_ERROR_COPY.notConnected,
    { code: 'not_connected' },
  );
}

function invalidRepository(): TeamServiceError {
  return new TeamServiceError(
    400,
    REVIEW_APPROVAL_POLICY_ERROR_COPY.invalidRepository,
    { code: 'invalid_repository' },
  );
}

/** Read the owner's policy. Flag off reads as unavailable with the default. */
export async function readReviewApprovalPolicy(
  actor: ReviewApprovalPolicyActor,
  owner: ReviewApprovalOwner,
  deps?: Partial<ReviewApprovalPolicyDeps>,
): Promise<ReviewApprovalPolicyReadResult> {
  const { flagEnabled } = withDeps(deps);
  if (!(await flagEnabled(actor))) {
    return {
      available: false,
      policy: DEFAULT_REVIEW_APPROVAL_POLICY,
      scopeLabel: null,
    };
  }
  const resolved = await resolveOwner(actor, owner);
  const row = await loadPolicyRow(resolved.where);
  return {
    available: true,
    policy: effectivePolicy(row, resolved.bound),
    scopeLabel: resolved.scopeLabel,
  };
}

/** Owner resolution for a write: flag, authorization, then a connection. */
async function resolveWritableOwner(
  actor: ReviewApprovalPolicyActor,
  owner: ReviewApprovalOwner,
  deps: ReviewApprovalPolicyDeps,
): Promise<ResolvedPolicyOwner & { bound: string }> {
  if (!(await deps.flagEnabled(actor))) throw unavailable();
  const resolved = await resolveOwner(actor, owner);
  if (!resolved.canUpdate) {
    throw new TeamServiceError(403, REVIEW_APPROVAL_POLICY_ERROR_COPY.notAdmin);
  }
  if (resolved.bound === null) throw notConnected();
  return { ...resolved, bound: resolved.bound };
}

async function resolveNewRepositories(
  resolved: ResolvedPolicyOwner,
  ids: readonly string[],
  deps: ReviewApprovalPolicyDeps,
): Promise<Map<string, ReviewApprovalRepository>> {
  const found = new Map<string, ReviewApprovalRepository>();
  if (ids.length === 0) return found;
  const { installationId } = resolved;
  if (installationId === null) throw invalidRepository();
  for (
    let start = 0;
    start < ids.length;
    start += REPOSITORY_LOOKUP_CONCURRENCY
  ) {
    const batch = ids.slice(start, start + REPOSITORY_LOOKUP_CONCURRENCY);
    const repositories = await Promise.all(
      batch.map(async (id) => {
        const numeric = Number(id);
        if (!Number.isSafeInteger(numeric)) return null;
        try {
          return await deps.getInstallationRepository(installationId, numeric);
        } catch (error) {
          // A 404 is answered as null by the lookup; other failures (an
          // outage, a rate limit) are not the caller's repository's fault.
          throw mapGitHubError(error);
        }
      }),
    );
    batch.forEach((id, index) => {
      const repository = repositories[index] ?? null;
      if (
        repository === null ||
        String(repository.id) !== id ||
        (resolved.kind === 'personal' &&
          repository.ownerId !== resolved.personalAccountId)
      ) {
        throw invalidRepository();
      }
      found.set(id, { id, fullName: repository.fullName });
    });
  }
  return found;
}

/**
 * Save the whole policy. Ids already stored (for the same bound account) keep
 * their stored names without a lookup; every other id must resolve through
 * the owner's installation (for a person, on their own GitHub account).
 */
export async function updateReviewApprovalPolicy(
  actor: ReviewApprovalPolicyActor,
  input: ReviewApprovalPolicyUpdateInput,
  deps?: Partial<ReviewApprovalPolicyDeps>,
): Promise<ReviewApprovalPolicyReadResult> {
  const resolvedDeps = withDeps(deps);
  const resolved = await resolveWritableOwner(actor, input.owner, resolvedDeps);
  const ids = [...new Set(input.repositoryIds)];
  if (ids.length > REVIEW_APPROVAL_MAX_REPOSITORIES) throw invalidRepository();
  const row = await loadPolicyRow(resolved.where);
  const stored = new Map(
    (row !== null && row.boundGitHubAccount === resolved.bound
      ? policyFromRow(row).repositories
      : []
    ).map((repository) => [repository.id, repository]),
  );
  const looked = await resolveNewRepositories(
    resolved,
    ids.filter((id) => !stored.has(id)),
    resolvedDeps,
  );
  const repositories = ids.map((id) => {
    const repository = stored.get(id) ?? looked.get(id);
    if (repository === undefined) throw invalidRepository();
    return repository;
  });
  const data = {
    enabled: input.enabled,
    minScore: input.minScore,
    repoScope: input.repoScope === 'selected' ? 'SELECTED' : 'ALL',
    repositories,
    boundGitHubAccount: resolved.bound,
    updatedByUserId: actor.id,
  } as const;
  const storedRepositories = repositories.map(({ id, fullName }) => ({
    id,
    fullName,
  }));
  // An upsert on the owner's unique column, so two first saves cannot
  // create two rows.
  const saved = await prisma.gitHubReviewApprovalPolicy.upsert({
    where: resolved.where,
    create: { ...resolved.where, ...data, repositories: storedRepositories },
    update: { ...data, repositories: storedRepositories },
    select: POLICY_ROW_SELECT,
  });
  return {
    available: true,
    policy: policyFromRow(saved),
    scopeLabel: resolved.scopeLabel,
  };
}

/** One repository picker page over the owner's installation. */
export async function listReviewApprovalRepositories(
  actor: ReviewApprovalPolicyActor,
  owner: ReviewApprovalOwner,
  page: { cursor?: string; query?: string },
  deps?: Partial<ReviewApprovalPolicyDeps>,
): Promise<GitHubRepositoryPickerPage> {
  const resolvedDeps = withDeps(deps);
  const resolved = await resolveWritableOwner(actor, owner, resolvedDeps);
  if (resolved.installationId === null) {
    // Personal scope with an ACTIVE connection but no installation on the
    // person's own account: nothing to pick, and saving still works.
    return { repositories: [], repositorySelection: null, nextCursor: null };
  }
  // A person's installation is on their own GitHub account, so it lists
  // only their repositories.
  return resolvedDeps.listPickerPage(resolved.installationId, page);
}
