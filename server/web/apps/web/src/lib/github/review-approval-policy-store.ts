// ---------------------------------------------------------------------------
// Code review approval policy reads: the person's review connection and the
// effective policy for a decision. Kept apart from the policy service, which
// loads the repository picker and the account graph, so the review publisher
// (and the cloud run modules that import it) never load them.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  DEFAULT_REVIEW_APPROVAL_POLICY,
  ReviewApprovalRepositorySchema,
  type ReviewApprovalPolicy,
} from '@canopy/protocol/settings';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { isUsableReviewTarget } from './review-installations';

/**
 * The person's GitHub connection and their usable installation target on
 * their own GitHub account (USER account whose id is the connection's).
 */
export async function loadPersonalReviewConnection(userId: number): Promise<{
  githubAccountId: string;
  githubLogin: string | null;
  targets: {
    installationId: string;
    accountId: string;
    accountLogin: string;
    accountType: 'USER' | 'ORGANIZATION';
  }[];
} | null> {
  const connection = await prisma.gitHubUserConnection.findUnique({
    where: { userId },
    select: {
      status: true,
      githubAccountId: true,
      githubLogin: true,
      verifiedGeneration: true,
      targets: {
        select: {
          installationId: true,
          accountId: true,
          accountLogin: true,
          accountType: true,
          status: true,
          permissionsApproved: true,
          verificationGeneration: true,
        },
      },
    },
  });
  if (
    connection === null ||
    connection.status !== 'ACTIVE' ||
    connection.githubAccountId === null
  ) {
    return null;
  }
  return {
    githubAccountId: connection.githubAccountId,
    githubLogin: connection.githubLogin,
    targets: connection.targets
      .filter((target) => isUsableReviewTarget(connection, target))
      .map((target) => ({
        installationId: target.installationId,
        accountId: target.accountId,
        accountLogin: target.accountLogin,
        accountType: target.accountType,
      })),
  };
}

const StoredRepositoriesSchema = z.array(ReviewApprovalRepositorySchema);

export interface PolicyRow {
  enabled: boolean;
  minScore: number;
  repoScope: 'ALL' | 'SELECTED';
  repositories: unknown;
  boundGitHubAccount: string;
}

export const POLICY_ROW_SELECT = {
  enabled: true,
  minScore: true,
  repoScope: true,
  repositories: true,
  boundGitHubAccount: true,
} as const;

export function policyFromRow(row: PolicyRow): ReviewApprovalPolicy {
  const repositories = StoredRepositoriesSchema.safeParse(row.repositories);
  return {
    enabled: row.enabled,
    minScore: row.minScore,
    repoScope: row.repoScope === 'SELECTED' ? 'selected' : 'all',
    repositories: repositories.success ? repositories.data : [],
  };
}

/**
 * The stored policy when it is bound to `bound`, otherwise the default. With
 * no current account (`bound === null`) the stored policy is shown as saved:
 * nothing can be approved without a connection anyway.
 */
export function effectivePolicy(
  row: PolicyRow | null,
  bound: string | null,
): ReviewApprovalPolicy {
  if (row === null) return DEFAULT_REVIEW_APPROVAL_POLICY;
  if (bound !== null && row.boundGitHubAccount !== bound) {
    return DEFAULT_REVIEW_APPROVAL_POLICY;
  }
  return policyFromRow(row);
}

export function loadPolicyRow(
  where: { organizationId: number } | { userId: number },
): Promise<PolicyRow | null> {
  return prisma.gitHubReviewApprovalPolicy.findUnique({
    where,
    select: POLICY_ROW_SELECT,
  });
}

/**
 * The policy a review decision uses: the stored one only while it is bound to
 * the GitHub account the decision runs under, otherwise the default (off).
 */
export async function loadEffectiveReviewApprovalPolicy(
  where: { organizationId: number } | { userId: number },
  bound: string,
): Promise<ReviewApprovalPolicy> {
  return effectivePolicy(await loadPolicyRow(where), bound);
}
