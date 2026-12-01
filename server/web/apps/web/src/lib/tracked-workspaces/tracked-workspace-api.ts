import type {
  OrgProjectDetail,
  OrgProjectGrant,
  OrgProjectPreference,
  OrgProjectRepository,
  OrgProjectRepositoryVisibility,
  OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import type {
  TrackedWorkspaceRepositoryVerification,
  WorkspaceInstanceState,
} from '../../../generated/client';
import { computeListing, resolveEffectiveGrant } from './listing';

/** The columns every projection needs, independent of the Prisma include shape. */
export interface TrackedWorkspaceRow {
  externalId: string;
  name: string;
  description: string | null;
  privateMemory?: boolean;
  kind: 'CODE' | 'COWORK';
  purpose: 'PROJECT' | 'DEFAULT_CHATS';
  source: 'MANUAL' | 'SEEDED' | 'MEMBER';
  visibility: 'ORGANIZATION' | 'PRIVATE';
  createdByUserId: number;
  location: 'LOCAL' | 'CLOUD';
  /** Absent from projections that do not select it; means single-repo. */
  topology?: 'SINGLE_REPO' | 'MULTI_REPO';
  state: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
  revision: number;
  authorizationVersion: number;
  updatedAt: Date;
  createdAt: Date;
  ownerType: 'USER' | 'ORGANIZATION';
  ownerOrganization: { externalId: string } | null;
  repositories: Array<{
    ordinal: number;
    provider?: 'GITHUB' | 'GENERIC';
    host: string;
    ownerLogin: string;
    repoName: string;
    providerRepoId: string | null;
    defaultBranch: string | null;
    verificationState: TrackedWorkspaceRepositoryVerification;
    /** GitHub display metadata (CAN-3489); null until a refresh reads it. */
    description?: string | null;
    visibility?: OrgProjectRepositoryVisibility | null;
    providerUpdatedAt?: Date | null;
  }>;
}

export interface CallerGrantView {
  directGrant: { defaultListed: boolean } | null;
  teamGrants: Array<{ defaultListed: boolean }>;
  /** The organization-wide grant exists and the caller is a current member. */
  organizationGrant: boolean;
  preference: OrgProjectPreference;
  administer: boolean;
  manageCloud: boolean;
  instance: { externalId: string; state: WorkspaceInstanceState } | null;
}

function toRepository(
  repository: TrackedWorkspaceRow['repositories'][number],
): OrgProjectRepository {
  return {
    provider: 'github',
    host: repository.host,
    owner: repository.ownerLogin,
    name: repository.repoName,
    providerRepoId: repository.providerRepoId,
    defaultBranch: repository.defaultBranch,
    verification: repository.verificationState,
    // Metadata a refresh has not read yet is left out, not sent as null.
    ...(typeof repository.description === 'string'
      ? { description: repository.description }
      : {}),
    ...(repository.visibility ? { visibility: repository.visibility } : {}),
    ...(repository.providerUpdatedAt
      ? { updatedAt: repository.providerUpdatedAt.toISOString() }
      : {}),
  };
}

function primaryRepository(
  row: TrackedWorkspaceRow,
): OrgProjectRepository | null {
  const first = [...row.repositories].sort((a, b) => a.ordinal - b.ordinal)[0];
  // This compatibility DTO only describes GitHub repositories. Personal
  // registrations may contain other hosts; never mislabel those as GitHub.
  if (
    first &&
    (first.host !== 'github.com' ||
      (first.provider !== undefined && first.provider !== 'GITHUB'))
  )
    return null;
  return first ? toRepository(first) : null;
}

export function toOrgProjectSummary(
  row: TrackedWorkspaceRow,
  caller: CallerGrantView,
): OrgProjectSummary {
  const personal = row.ownerType === 'USER';
  const effective =
    personal || row.purpose === 'DEFAULT_CHATS'
      ? { effectiveUseGrant: true, defaultListed: true }
      : resolveEffectiveGrant({
          directGrant: caller.directGrant,
          teamGrants: caller.teamGrants,
          organizationGrant: caller.organizationGrant,
        });
  return {
    id: row.externalId,
    organizationId: row.ownerOrganization?.externalId ?? null,
    name: row.name,
    description: row.description,
    ...(typeof row.privateMemory === 'boolean'
      ? { privateMemory: row.privateMemory }
      : {}),
    kind: row.kind,
    purpose: row.purpose === 'DEFAULT_CHATS' ? 'default-chats' : 'project',
    visibility: row.visibility === 'PRIVATE' ? 'private' : 'organization',
    memberOwned: row.source === 'MEMBER',
    location: row.location,
    repository: primaryRepository(row),
    repositories: [...row.repositories]
      .sort((a, b) => a.ordinal - b.ordinal)
      .filter(
        (repository) =>
          repository.host === 'github.com' &&
          (repository.provider === undefined ||
            repository.provider === 'GITHUB'),
      )
      .map(toRepository),
    repositoryCount: row.repositories.length,
    repositoriesComplete: row.repositories.every(
      (repository) =>
        repository.host === 'github.com' &&
        (repository.provider === undefined || repository.provider === 'GITHUB'),
    ),
    materializationVersion: 1,
    topology: row.topology === 'MULTI_REPO' ? 'multi-repo' : 'single-repo',
    state: row.state,
    revision: row.revision,
    authorizationVersion: row.authorizationVersion,
    defaultListed: effective.defaultListed,
    preference: caller.preference,
    listed: computeListing({
      effectiveUseGrant: effective.effectiveUseGrant,
      defaultListed: effective.defaultListed,
      preference: caller.preference,
    }),
    capabilities: {
      administer: personal ? true : caller.administer,
      use: row.state === 'ACTIVE' && effective.effectiveUseGrant,
      manageCloud: personal ? false : caller.manageCloud,
    },
    instance: caller.instance
      ? { id: caller.instance.externalId, state: caller.instance.state }
      : null,
  };
}

export interface TrackedWorkspaceDetailRow extends TrackedWorkspaceRow {
  createdBy: { externalId: string; name: string | null };
  userGrants: Array<{
    defaultListed: boolean;
    membership: { user: { externalId: string } };
  }>;
  teamGrants: Array<{ defaultListed: boolean; team: { externalId: string } }>;
  /** At most one row: the organization-wide grant, when present. */
  organizationGrants: Array<{ id: number }>;
}

export function toOrgProjectDetail(
  row: TrackedWorkspaceDetailRow,
  caller: CallerGrantView,
): OrgProjectDetail {
  const grants: OrgProjectGrant[] = [
    ...row.userGrants.map((grant) => ({
      principal: {
        type: 'user' as const,
        userId: grant.membership.user.externalId,
      },
      defaultListed: grant.defaultListed,
    })),
    ...row.teamGrants.map((grant) => ({
      principal: { type: 'team' as const, teamId: grant.team.externalId },
      defaultListed: grant.defaultListed,
    })),
    // Never listed by default; one entry however many rows are selected.
    ...(row.organizationGrants.length > 0
      ? [{ principal: { type: 'organization' as const }, defaultListed: false }]
      : []),
  ];
  return {
    ...toOrgProjectSummary(row, caller),
    grants,
    createdBy: { id: row.createdBy.externalId, name: row.createdBy.name },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
