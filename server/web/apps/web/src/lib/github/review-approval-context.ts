// ---------------------------------------------------------------------------
// Review approval context shared by the review publisher and the approval
// readiness read, so the two can't disagree about which installation an
// organization's reviews post through or whose GitHub identity a requester
// has. Database reads only: no GitHub calls.
// ---------------------------------------------------------------------------

import 'server-only';
import { prisma } from '@/lib/prisma';
import { requireMembership } from '@/lib/teams/team-service';

/** An organization's active review installation, as its members see it. */
export interface OrganizationReviewInstallation {
  /** Internal organization id: where its policy row lives. */
  organizationId: number;
  organizationName: string;
  installationId: number;
  /** GitHub login the App is installed on; null when the row never stored it. */
  accountLogin: string | null;
}

/**
 * The organization's ACTIVE GitHub App installation for a member, or `null`
 * when there is none to use: not a member, an unknown or personal
 * organization, or no active connection. Not a member and unknown are the
 * same answer, so a non-member learns nothing.
 */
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

/**
 * The requester's verified GitHub identity for a write-access check:
 * - `usable`: an ACTIVE connection with both an account id and a login.
 * - `needs_reauth`: NEEDS_REAUTH, or ACTIVE without an account id or login.
 * - `missing`: no row, DISCONNECTED, or any other status.
 */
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

/** The signed-in person's review identity (one row read). */
export async function reviewRequesterIdentity(
  userId: number,
): Promise<ReviewRequesterIdentity> {
  const row = await prisma.gitHubUserConnection.findUnique({
    where: { userId },
    select: { status: true, githubAccountId: true, githubLogin: true },
  });
  return reviewRequesterIdentityFromRow(row);
}
