import 'server-only';
import { prisma } from '@/lib/prisma';
import { requireMembership } from '@/lib/teams/team-service';

export interface OrganizationReviewInstallation {
  organizationId: number;
  organizationName: string;
  installationId: number;
  accountLogin: string | null;
}

export async function resolveOrganizationReviewInstallation(
  userId: number,
  orgExternalId: string,
): Promise<OrganizationReviewInstallation | null> {
  let membership: Awaited<ReturnType<typeof requireMembership>>;
  try {
    membership = await requireMembership(userId, orgExternalId);
  } catch {
    return null;
  }
  if (membership.isPersonal) return null;
  const connection = await prisma.organizationGitHubConnection.findUnique({
    where: { organizationId: membership.orgId },
    select: { installationId: true, status: true, accountLogin: true },
  });
  if (connection === null || connection.status !== 'ACTIVE') return null;
  return {
    organizationId: membership.orgId,
    organizationName: membership.orgName,
    installationId: connection.installationId,
    accountLogin: connection.accountLogin ?? null,
  };
}

export type ReviewRequesterIdentity =
  | { kind: 'usable'; id: string; login: string }
  | { kind: 'needs_reauth' }
  | { kind: 'missing' };

export function reviewRequesterIdentityFromRow(
  row: {
    status: string;
    githubAccountId: string | null;
    githubLogin: string | null;
  } | null,
): ReviewRequesterIdentity {
  if (row === null) return { kind: 'missing' };
  if (row.status === 'NEEDS_REAUTH') return { kind: 'needs_reauth' };
  if (row.status !== 'ACTIVE') return { kind: 'missing' };
  if (
    row.githubAccountId === null ||
    row.githubAccountId === '' ||
    row.githubLogin === null ||
    row.githubLogin === ''
  ) {
    return { kind: 'needs_reauth' };
  }
  return { kind: 'usable', id: row.githubAccountId, login: row.githubLogin };
}

export async function reviewRequesterIdentity(
  userId: number,
): Promise<ReviewRequesterIdentity> {
  const row = await prisma.gitHubUserConnection.findUnique({
    where: { userId },
    select: { status: true, githubAccountId: true, githubLogin: true },
  });
  return reviewRequesterIdentityFromRow(row);
}
