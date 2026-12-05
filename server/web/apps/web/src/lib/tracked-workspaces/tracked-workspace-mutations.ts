import { lockOrganizationRecommendations } from '@/lib/capability-setup/recommendation-lock';
import { randomUUID } from 'node:crypto';
import type {
  CreateOrgProjectOutcome,
  CreateOrgProjectsRequest,
  OrgProjectDetail,
  OrgProjectGrant,
  OrgProjectLifecycleRequest,
  OrgProjectLifecycleResult,
  OrgProjectPreference,
  OrgProjectSummary,
  ReplaceOrgProjectGrantsRequest,
  UpdateOrgProjectRequest,
  OrgProjectLifecycleAction,
} from '@canopy/protocol/org-projects';
import {
  ORG_PROJECT_LIMITS,
  normalizeOrgProjectName,
} from '@canopy/protocol/org-projects';
import {
  assertOrganizationProjectNameAvailable,
  assertNoSharedMultiRepoNameCollision,
} from './organization-project-names';
import {
  ToolReceiptSettledError,
  type ToolReceiptHook,
} from '@/lib/mcp-server/tool-receipts';
import { isUuid } from '@/lib/uuid';
import type {
  Prisma,
  TrackedWorkspaceRepositoryVisibility,
  TrackedWorkspaceSource,
} from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import { runSerializableWrite } from './serializable';
import { recordProjectLifecycleEvent } from './project-identity/lifecycle-events';
import { orphanProjectMemory } from './project-identity/memory-hook';
import {
  canManageCloud,
  currentTeamMembershipWhere,
  isAdministratorRole,
  resolveTrackedWorkspaceAccess,
} from './tracked-workspace-authorizer';
import {
  loadOrgProjectDetail,
  loadOrgProjectSummary,
  requireOrganizationMembership,
} from './tracked-workspace-service';

/**
 * Catalog mutations for organization projects (CAN-2942, part 2). Every
 * write re-checks live membership and role, runs under SERIALIZABLE, uses
 * compare-and-set on `revision` / `authorizationVersion`, and records a typed
 * `WorkspaceAuditEvent` naming the changed fields only.
 */

function invalid(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(400, message, 'invalid_request');
}

function conflict(message: string): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(409, message, 'conflict');
}

function rejectDefaultChatsMutation(purpose: 'PROJECT' | 'DEFAULT_CHATS') {
  if (purpose === 'DEFAULT_CHATS') {
    throw conflict('The default Chats project cannot be changed');
  }
}

export interface ResolvedGrants {
  users: Array<{ userId: number; defaultListed: boolean }>;
  teams: Array<{ teamId: number; defaultListed: boolean }>;
  /** The organization-wide ("everyone") grant, CAN-3411. */
  organization: boolean;
}

async function resolveGrantPrincipals(
  tx: Prisma.TransactionClient,
  organizationId: number,
  grants: readonly OrgProjectGrant[],
): Promise<ResolvedGrants> {
  if (grants.length > ORG_PROJECT_LIMITS.grantsPerProject) {
    throw invalid(
      `At most ${ORG_PROJECT_LIMITS.grantsPerProject} grants per project`,
    );
  }
  const userIds = grants.flatMap((grant): string[] =>
    grant.principal.type === 'user' && isUuid(grant.principal.userId)
      ? [grant.principal.userId]
      : [],
  );
  const teamIds = grants.flatMap((grant): string[] =>
    grant.principal.type === 'team' && isUuid(grant.principal.teamId)
      ? [grant.principal.teamId]
      : [],
  );
  const memberships =
    userIds.length > 0
      ? await tx.organizationUser.findMany({
          where: { organizationId, user: { externalId: { in: userIds } } },
          select: { userId: true, user: { select: { externalId: true } } },
        })
      : [];
  const organizationTeams =
    teamIds.length > 0
      ? await tx.organizationTeam.findMany({
          where: { organizationId, externalId: { in: teamIds } },
          select: { id: true, externalId: true },
        })
      : [];
  const usersById = new Map(
    memberships.map((membership): [string, number] => [
      membership.user.externalId,
      membership.userId,
    ]),
  );
  const teamsById = new Map(
    organizationTeams.map((team): [string, number] => [
      team.externalId,
      team.id,
    ]),
  );
  const users: ResolvedGrants['users'] = [];
  const teams: ResolvedGrants['teams'] = [];
  let organization = false;
  const seen = new Set<string>();
  for (const grant of grants) {
    if (typeof grant.defaultListed !== 'boolean') {
      throw invalid('Each grant needs a boolean defaultListed');
    }
    const principal = grant.principal;
    if (principal.type === 'user') {
      if (!isUuid(principal.userId) || seen.has(`user:${principal.userId}`)) {
        throw invalid('Invalid or duplicate user principal');
      }
      seen.add(`user:${principal.userId}`);
      const userId = usersById.get(principal.userId.toLowerCase());
      if (userId === undefined) {
        throw invalid('Grant principal is not a member of this organization');
      }
      users.push({ userId, defaultListed: grant.defaultListed });
    } else if (principal.type === 'team') {
      if (!isUuid(principal.teamId) || seen.has(`team:${principal.teamId}`)) {
        throw invalid('Invalid or duplicate team principal');
      }
      seen.add(`team:${principal.teamId}`);
      const teamId = teamsById.get(principal.teamId.toLowerCase());
      if (teamId === undefined) {
        throw invalid('Grant principal is not a team of this organization');
      }
      teams.push({ teamId, defaultListed: grant.defaultListed });
    } else if (principal.type === 'organization') {
      if (organization) {
        throw invalid('Duplicate organization principal');
      }
      // Everyone can add it from the catalog; it never lists by default.
      if (grant.defaultListed) {
        throw invalid('The organization grant cannot be listed by default');
      }
      organization = true;
    } else {
      throw invalid('Unknown grant principal type');
    }
  }
  return { users, teams, organization };
}

type WorkspaceAuditEventType = NonNullable<
  Prisma.WorkspaceAuditEventUncheckedCreateInput['eventType']
>;

/**
 * Closed field vocabulary mirrored by the `workspace_audit_events_changed_fields_check`
 * constraint: audit rows name what changed, never the values.
 */
type WorkspaceAuditChangedField =
  | 'privateMemory'
  | 'name'
  | 'description'
  | 'repositories'
  | 'grants'
  | 'visibility'
  | 'state'
  | 'preference'
  | 'instance';

/** Cloud project lifecycle events (CAN-5189) for administrator actions. */
const LIFECYCLE_EVENT: Record<
  OrgProjectLifecycleAction,
  'archived' | 'restored' | 'deleted'
> = { archive: 'archived', restore: 'restored', delete: 'deleted' };

const LIFECYCLE_AUDIT_EVENT: Record<
  OrgProjectLifecycleAction,
  WorkspaceAuditEventType
> = {
  archive: 'LIFECYCLE_ARCHIVE',
  restore: 'LIFECYCLE_RESTORE',
  delete: 'LIFECYCLE_DELETE',
};

export async function writeAudit(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: number | null;
    trackedWorkspaceId: number;
    /** Null for a system action (GitHub App seeding). */
    actorUserId: number | null;
    eventType: WorkspaceAuditEventType;
    changedFields: WorkspaceAuditChangedField[];
  },
): Promise<void> {
  await tx.workspaceAuditEvent.create({
    data: { ...input, correlationId: randomUUID() },
  });
}

/**
 * Grant writers take the owning organization row before any grant or project
 * row, in the same FOR UPDATE mode as the organization authority writers and
 * the cloud memory disclosure fence. Their later project update and audit
 * insert take it anyway through the personal-organization triggers; taking it
 * first means they never hold a grant row while waiting for it. The global
 * order is documented beside `claimCloudMemoryExposure`.
 */
async function lockGrantOrganization(
  tx: Prisma.TransactionClient,
  organizationId: number,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`;
}

export function validateOrgProjectName(name: string): string {
  const trimmed = normalizeOrgProjectName(name);
  if (trimmed.length === 0 || trimmed.length > ORG_PROJECT_LIMITS.nameLength) {
    throw invalid(
      `Name must be 1 to ${ORG_PROJECT_LIMITS.nameLength} characters`,
    );
  }
  return trimmed;
}

function validateDescription(description: string | null): string | null {
  if (description === null) {
    return null;
  }
  const trimmed = description.trim();
  if (trimmed.length > ORG_PROJECT_LIMITS.descriptionLength) {
    throw invalid(
      `Description must be at most ${ORG_PROJECT_LIMITS.descriptionLength} characters`,
    );
  }
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Optional repository verifier (CAN-2945 wires the GitHub installation
 * lookup). Without one, repositories are stored `UNVERIFIED` and the desktop
 * treats them as needing GitHub access before setup.
 */
export interface RepositoryVerifier {
  (
    organizationId: number,
    providerRepoId: string,
  ): Promise<{
    /** The provider's canonical id, which replaces the client-supplied one. */
    providerRepoId: string;
    owner: string;
    name: string;
    defaultBranch: string | null;
  } | null>;
}

type VerifiedRepository = NonNullable<Awaited<ReturnType<RepositoryVerifier>>>;

export interface TrackedWorkspaceMutationOptions {
  onCommit?: ToolReceiptHook;
}

export interface CreateOrganizationProjectsOptions {
  verifyRepository?: RepositoryVerifier;
  /**
   * Give every created definition the organization-wide ("everyone") grant,
   * in addition to `request.grants` (CAN-3411). A repository that already
   * has a project keeps its grants. GitHub App seeding (CAN-3412) adds the
   * same grant through {@link createOrganizationProjectIfAbsent}.
   */
  grantEveryone?: boolean;
  /** Explicit identity for a single created project. */
  externalId?: string;
  /** Settle a tool receipt inside the project transaction. */
  onCommit?: ToolReceiptHook;
}

async function settleProjectReceipt(
  onCommit: ToolReceiptHook | undefined,
  tx: Prisma.TransactionClient,
  externalId: string,
): Promise<void> {
  if (onCommit) {
    await onCommit(tx, { kind: 'organization_project', externalId });
  }
}

/** Users who currently hold an effective grant on a definition. */
async function effectiveGrantHolders(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
): Promise<Set<number>> {
  const [direct, viaTeams, viaOrganization] = await Promise.all([
    tx.trackedWorkspaceUserGrant.findMany({
      where: { trackedWorkspaceId },
      select: { userId: true },
    }),
    tx.trackedWorkspaceTeamGrant.findMany({
      where: { trackedWorkspaceId },
      select: { team: { select: { users: { select: { userId: true } } } } },
    }),
    // Every current member of the live owning organization, when the
    // organization-wide grant exists.
    tx.organizationUser.findMany({
      where: {
        organization: {
          deletedAt: null,
          ownedTrackedWorkspaces: {
            some: {
              id: trackedWorkspaceId,
              organizationGrants: { some: {} },
            },
          },
        },
      },
      select: { userId: true },
    }),
  ]);
  const holders = new Set<number>(direct.map((grant) => grant.userId));
  for (const member of viaOrganization) {
    holders.add(member.userId);
  }
  const teamUsers = new Set<number>();
  for (const grant of viaTeams) {
    for (const member of grant.team.users) {
      teamUsers.add(member.userId);
    }
  }
  for (const userId of teamUsers) {
    const membership = await currentTeamMembershipWhere(userId, tx);
    const count = await tx.trackedWorkspaceTeamGrant.count({
      where: { trackedWorkspaceId, team: { users: { some: membership } } },
    });
    if (count > 0) {
      holders.add(userId);
    }
  }
  return holders;
}

/**
 * A member who lost their last grant starts from FOLLOW_DEFAULTS on a later
 * re-grant; an old Add or Dismiss must not silently apply.
 */
async function resetLostPreferences(
  tx: Prisma.TransactionClient,
  trackedWorkspaceId: number,
  before: ReadonlySet<number>,
): Promise<void> {
  const after = await effectiveGrantHolders(tx, trackedWorkspaceId);
  const lost = [...before].filter((userId) => !after.has(userId));
  if (lost.length > 0) {
    await tx.trackedWorkspacePreference.deleteMany({
      where: { trackedWorkspaceId, userId: { in: lost } },
    });
  }
}

export type EveryoneGrantChange = 'added' | 'removed' | 'unchanged';

export interface SetEveryoneGrantInput {
  /** Internal id of an organization-owned definition that is not deleted. */
  trackedWorkspaceId: number;
  /** `true` gives every current member access; `false` returns the project to explicit grants. */
  enabled: boolean;
  /** Who made the change, for the audit trail; `null` for a system action such as GitHub App seeding. */
  actorUserId: number | null;
}

/**
 * Add or remove the organization-wide ("everyone") grant on one organization
 * project (CAN-3411). This is the typed entry point for trusted server code,
 * such as the GitHub App seeder (CAN-3412). It takes the internal id and
 * performs no membership or role check, so callers authorize first.
 * Administrators change grants through {@link replaceGrants} (the grants
 * route), which applies the owner/admin check.
 *
 * A change advances `authorizationVersion`, so an administrator's open grant
 * editor gets a conflict instead of overwriting it. It also writes a
 * `GRANTS_REPLACED` audit event. On removal, it resets the listing preference
 * of every member who lost their last grant, as `replaceGrants` does. Setting
 * the current value changes nothing. Personal, missing, and deleted
 * definitions are a 404: a Personal project never gets the grant.
 *
 * Runs in its own SERIALIZABLE write unless the caller passes a transaction.
 */
export async function setOrganizationProjectEveryoneGrant(
  input: SetEveryoneGrantInput,
  client?: Prisma.TransactionClient,
): Promise<EveryoneGrantChange> {
  const write = async (
    tx: Prisma.TransactionClient,
  ): Promise<EveryoneGrantChange> => {
    const workspace = await tx.trackedWorkspace.findFirst({
      where: {
        id: input.trackedWorkspaceId,
        ownerType: 'ORGANIZATION',
        state: { not: 'DELETED' },
      },
      select: {
        id: true,
        ownerOrganizationId: true,
        organizationGrants: { select: { id: true } },
      },
    });
    if (!workspace || workspace.ownerOrganizationId === null) {
      throw trackedWorkspaceNotFound();
    }
    if (workspace.organizationGrants.length > 0 === input.enabled) {
      return 'unchanged';
    }
    await lockGrantOrganization(tx, workspace.ownerOrganizationId);
    if (input.enabled) {
      await tx.trackedWorkspaceOrganizationGrant.create({
        data: {
          trackedWorkspaceId: workspace.id,
          organizationId: workspace.ownerOrganizationId,
          grantedByUserId: input.actorUserId,
        },
      });
    } else {
      const before = await effectiveGrantHolders(tx, workspace.id);
      await tx.trackedWorkspaceOrganizationGrant.deleteMany({
        where: { trackedWorkspaceId: workspace.id },
      });
      await resetLostPreferences(tx, workspace.id, before);
    }
    await tx.trackedWorkspace.update({
      where: { id: workspace.id },
      data: { authorizationVersion: { increment: 1 } },
    });
    await writeAudit(tx, {
      organizationId: workspace.ownerOrganizationId,
      trackedWorkspaceId: workspace.id,
      actorUserId: input.actorUserId,
      eventType: 'GRANTS_REPLACED',
      changedFields: ['grants'],
    });
    return input.enabled ? 'added' : 'removed';
  };
  return client
    ? write(client)
    : runSerializableWrite(
        write,
        'Another access change to this project is in progress',
      );
}

/** A repository to turn into an organization project, already validated. */
export interface OrganizationProjectRepository {
  /** GitHub's immutable id, the identity a project is deduplicated on. */
  providerRepoId: string;
  owner: string;
  name: string;
  defaultBranch: string | null;
  /** Defaults to the repository name. */
  displayName?: string;
  /** GitHub display metadata (CAN-3489); seeding supplies it, admins do not. */
  metadata?: OrganizationProjectRepositoryMetadata;
}

/** The columns seeding copies from GitHub onto a project repository (CAN-3489). */
export interface OrganizationProjectRepositoryMetadata {
  description: string | null;
  visibility: TrackedWorkspaceRepositoryVisibility;
  providerUpdatedAt: Date | null;
}

export interface CreateOrganizationProjectInput {
  /** Explicit external identity used by receipt-backed creation. */
  externalId?: string;
  privateMemory?: boolean;
  organizationId: number;
  /** Stored as the definition's creator; the column is required. */
  createdByUserId: number;
  /**
   * Grant and audit attribution; `null` for a system action (GitHub App
   * seeding), which may only add the everyone grant.
   */
  actorUserId: number | null;
  repository: OrganizationProjectRepository;
  /** Whether the organization's GitHub App installation confirmed the repository. */
  verified: boolean;
  grants: ResolvedGrants;
  /** Add the organization-wide ("everyone") grant (CAN-3411). */
  grantEveryone: boolean;
  source: TrackedWorkspaceSource;
}

/** No explicit grants: seeded projects start with only the everyone grant. */
export const NO_EXPLICIT_GRANTS: ResolvedGrants = {
  users: [],
  teams: [],
  organization: false,
};

/** Member and team grants always name the administrator who gave them. */
function requireGrantingUser(actorUserId: number | null): number {
  if (actorUserId === null) {
    throw invalid('Member and team grants need an acting administrator');
  }
  return actorUserId;
}

/**
 * The live (not deleted) organization project for a GitHub repository, if
 * any. This is the uniqueness rule every creation path shares: an archived
 * project still counts, so a repository never gets a second project. A
 * member's private project (CAN-3532) only copies organization repositories
 * and is not the organization's project for them.
 */
export async function findOrganizationProjectForRepository(
  tx: Prisma.TransactionClient,
  organizationId: number,
  providerRepoId: string,
): Promise<{ id: number } | null> {
  return tx.trackedWorkspace.findFirst({
    where: {
      ownerOrganizationId: organizationId,
      visibility: 'ORGANIZATION',
      state: { not: 'DELETED' },
      topology: 'SINGLE_REPO',
      repositories: { some: { provider: 'GITHUB', providerRepoId } },
    },
    select: { id: true },
  });
}

/**
 * Another organization's non-deleted, organization-visible holder of the
 * canonical GitHub repository. Archived definitions still establish ownership;
 * membership in that organization is deliberately irrelevant to history transfer.
 */
export async function findOtherOrganizationProjectForRepository(
  tx: Prisma.TransactionClient,
  organizationId: number,
  repository: { host: string; ownerLogin: string; repoName: string },
): Promise<{ id: number } | null> {
  return tx.trackedWorkspace.findFirst({
    where: {
      ownerOrganizationId: { not: organizationId },
      visibility: 'ORGANIZATION',
      state: { not: 'DELETED' },
      repositories: {
        some: {
          provider: 'GITHUB',
          host: { equals: repository.host, mode: 'insensitive' },
          ownerLogin: { equals: repository.ownerLogin, mode: 'insensitive' },
          repoName: { equals: repository.repoName, mode: 'insensitive' },
        },
      },
    },
    select: { id: true },
  });
}

/**
 * Create one single-repository organization project with the organization's
 * default settings, unless the repository already has one. This is the one
 * creation path shared by administrators ({@link createOrganizationProjects})
 * and GitHub App seeding (CAN-3412).
 *
 * It performs no membership, role, or entitlement check: callers authorize
 * first. It must run inside a SERIALIZABLE transaction. There is no unique
 * index on (organization, repository), so SERIALIZABLE is what keeps two
 * concurrent creations of the same repository from both inserting: one of
 * them aborts, and its retry sees the other's project.
 */
export async function createOrganizationProjectIfAbsent(
  tx: Prisma.TransactionClient,
  input: CreateOrganizationProjectInput,
): Promise<{ created: boolean; trackedWorkspaceId: number }> {
  const { organizationId, repository } = input;
  const existing = await findOrganizationProjectForRepository(
    tx,
    organizationId,
    repository.providerRepoId,
  );
  if (existing) {
    return { created: false, trackedWorkspaceId: existing.id };
  }
  await assertNoSharedMultiRepoNameCollision(
    tx,
    organizationId,
    repository.displayName ?? repository.name,
  );
  await lockOrganizationRecommendations(tx, organizationId, 'shared');
  const created = await tx.trackedWorkspace.create({
    data: {
      ...(input.externalId === undefined
        ? {}
        : { externalId: input.externalId }),
      ownerType: 'ORGANIZATION',
      privateMemory: input.privateMemory ?? false,
      ownerOrganizationId: organizationId,
      createdByUserId: input.createdByUserId,
      name: validateOrgProjectName(repository.displayName ?? repository.name),
      kind: 'CODE',
      location: 'LOCAL',
      topology: 'SINGLE_REPO',
      layout: 'TREE',
      source: input.source,
      repositories: {
        create: {
          provider: 'GITHUB',
          host: 'github.com',
          ownerLogin: repository.owner.trim(),
          repoName: repository.name.trim(),
          providerRepoId: repository.providerRepoId,
          defaultBranch: repository.defaultBranch,
          ordinal: 0,
          verificationState: input.verified ? 'VERIFIED' : 'UNVERIFIED',
          verifiedAt: input.verified ? new Date() : null,
          ...repository.metadata,
        },
      },
    },
    select: { id: true },
  });
  if (input.grants.users.length > 0) {
    const grantedByUserId = requireGrantingUser(input.actorUserId);
    await tx.trackedWorkspaceUserGrant.createMany({
      data: input.grants.users.map((grant) => ({
        trackedWorkspaceId: created.id,
        organizationId,
        userId: grant.userId,
        defaultListed: grant.defaultListed,
        grantedByUserId,
      })),
    });
  }
  if (input.grants.teams.length > 0) {
    const grantedByUserId = requireGrantingUser(input.actorUserId);
    await tx.trackedWorkspaceTeamGrant.createMany({
      data: input.grants.teams.map((grant) => ({
        trackedWorkspaceId: created.id,
        organizationId,
        teamId: grant.teamId,
        defaultListed: grant.defaultListed,
        grantedByUserId,
      })),
    });
  }
  if (input.grants.organization || input.grantEveryone) {
    await tx.trackedWorkspaceOrganizationGrant.create({
      data: {
        trackedWorkspaceId: created.id,
        organizationId,
        grantedByUserId: input.actorUserId,
      },
    });
  }
  await writeAudit(tx, {
    organizationId,
    trackedWorkspaceId: created.id,
    actorUserId: input.actorUserId,
    eventType: 'DEFINITION_CREATED',
    changedFields:
      input.privateMemory === undefined
        ? ['name', 'repositories', 'grants']
        : ['name', 'repositories', 'grants', 'privateMemory'],
  });
  return { created: true, trackedWorkspaceId: created.id };
}

export async function createOrganizationProjects(
  actor: { id: number },
  organizationExternalId: string,
  request: CreateOrgProjectsRequest,
  options: CreateOrganizationProjectsOptions = {},
): Promise<{ results: CreateOrgProjectOutcome[] }> {
  const membership = await requireOrganizationMembership(
    actor,
    organizationExternalId,
  );
  if (!isAdministratorRole(membership.role)) {
    throw trackedWorkspaceNotFound();
  }
  if (
    !Array.isArray(request.repositories) ||
    request.repositories.length === 0 ||
    request.repositories.length > ORG_PROJECT_LIMITS.repositoriesPerCreate
  ) {
    throw invalid(
      `Select 1 to ${ORG_PROJECT_LIMITS.repositoriesPerCreate} repositories`,
    );
  }
  if (
    (options.externalId !== undefined || options.onCommit !== undefined) &&
    request.repositories.length !== 1
  ) {
    throw invalid('Receipt-backed project creation accepts one repository');
  }
  for (const repository of request.repositories) {
    if (
      typeof repository.providerRepoId !== 'string' ||
      repository.providerRepoId.trim().length === 0 ||
      repository.providerRepoId.length > 64 ||
      typeof repository.owner !== 'string' ||
      repository.owner.trim().length === 0 ||
      repository.owner.length > 255 ||
      typeof repository.name !== 'string' ||
      repository.name.trim().length === 0 ||
      repository.name.length > 255 ||
      (repository.defaultBranch !== undefined &&
        repository.defaultBranch !== null &&
        (typeof repository.defaultBranch !== 'string' ||
          repository.defaultBranch.length > 255))
    ) {
      throw invalid('Each repository needs a provider id, owner, and name');
    }
    if (repository.displayName !== undefined) {
      validateOrgProjectName(repository.displayName);
    }
  }
  if (
    request.privateMemory !== undefined &&
    typeof request.privateMemory !== 'boolean'
  ) {
    throw invalid('privateMemory must be a boolean');
  }
  // Verification talks to GitHub, so it runs BEFORE any serializable write:
  // a network round trip inside the transaction would race the interactive
  // transaction timeout, and a verification failure on a later repository
  // must not leave earlier rows committed. A verifier error therefore fails
  // the whole request with nothing written.
  const verifications = new Map<string, VerifiedRepository | null>();
  if (options.verifyRepository) {
    for (const repository of request.repositories) {
      const providerRepoId = repository.providerRepoId.trim();
      if (!verifications.has(providerRepoId)) {
        verifications.set(
          providerRepoId,
          await options.verifyRepository(
            membership.organizationId,
            providerRepoId,
          ),
        );
      }
    }
  }

  const results: CreateOrgProjectOutcome[] = [];
  for (const repository of request.repositories) {
    const requestedRepoId = repository.providerRepoId.trim();
    const verified = options.verifyRepository
      ? (verifications.get(requestedRepoId) ?? null)
      : null;
    if (options.verifyRepository && !verified) {
      results.push({
        providerRepoId: requestedRepoId,
        outcome: 'error',
        error: 'repository-not-in-installation',
      });
      continue;
    }
    // Deduplicate and persist the canonical id the installation reported.
    const providerRepoId = verified?.providerRepoId ?? requestedRepoId;
    try {
      const outcome = await runSerializableWrite(async (tx) => {
        const membership = await requireOrganizationMembership(
          actor,
          organizationExternalId,
          tx,
        );
        if (isAdministratorRole(membership.role) === false) {
          throw trackedWorkspaceNotFound();
        }
        // Resolved inside each repository transaction so a member removed
        // between rows cannot still receive a grant; set-based, two queries.
        const grants = await resolveGrantPrincipals(
          tx,
          membership.organizationId,
          request.grants,
        );
        const written = await createOrganizationProjectIfAbsent(tx, {
          ...(options.externalId === undefined
            ? {}
            : { externalId: options.externalId }),
          organizationId: membership.organizationId,
          createdByUserId: actor.id,
          actorUserId: actor.id,
          repository: {
            providerRepoId,
            owner: verified?.owner ?? repository.owner,
            name: verified?.name ?? repository.name,
            defaultBranch:
              verified?.defaultBranch ?? repository.defaultBranch ?? null,
            // The definition keeps the requested name; only the repository
            // coordinates take the installation's canonical values.
            displayName: repository.displayName ?? repository.name,
          },
          verified: verified !== null,
          grants,
          grantEveryone: options.grantEveryone === true,
          source: 'MANUAL',
          privateMemory: request.privateMemory,
        });
        if (!written.created) {
          const project = await loadOrgProjectDetail(
            tx,
            written.trackedWorkspaceId,
            actor.id,
            true,
            canManageCloud(membership.role),
          );
          await settleProjectReceipt(options.onCommit, tx, project.id);
          return {
            providerRepoId,
            outcome: 'exists' as const,
            project,
          };
        }
        const project = await loadOrgProjectDetail(
          tx,
          written.trackedWorkspaceId,
          actor.id,
          true,
          canManageCloud(membership.role),
        );
        await settleProjectReceipt(options.onCommit, tx, project.id);
        return {
          providerRepoId,
          outcome: 'created' as const,
          project,
        };
      }, 'Another change to this organization is in progress');
      results.push(outcome);
    } catch (error) {
      if (error instanceof ToolReceiptSettledError) throw error;
      // A receipt-backed call has one result; preserve its typed refusal for
      // the adapter rather than erasing status in the browser batch envelope.
      if (options.onCommit !== undefined) throw error;
      if (
        error instanceof TrackedWorkspaceServiceError &&
        error.status === 400
      ) {
        throw error;
      }
      if (error instanceof TrackedWorkspaceServiceError) {
        results.push({
          providerRepoId,
          outcome: 'error',
          error: error.message,
        });
        continue;
      }
      throw error;
    }
  }
  return { results };
}

export async function updateProject(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  request: UpdateOrgProjectRequest,
  expectedOrganizationExternalId?: string,
  options: TrackedWorkspaceMutationOptions = {},
): Promise<OrgProjectDetail> {
  if (!Number.isInteger(request.revision) || request.revision < 1) {
    throw invalid('revision must be a positive integer');
  }
  const data: Prisma.TrackedWorkspaceUpdateManyMutationInput = {};
  const changedFields: WorkspaceAuditChangedField[] = [];
  if (request.name !== undefined) {
    data.name = validateOrgProjectName(request.name);
    changedFields.push('name');
  }
  if (request.description !== undefined) {
    data.description = validateDescription(request.description);
    changedFields.push('description');
  }
  if (request.privateMemory !== undefined) {
    if (typeof request.privateMemory !== 'boolean')
      throw invalid('privateMemory must be a boolean');
    data.privateMemory = request.privateMemory;
    changedFields.push('privateMemory');
  }
  if (changedFields.length === 0) {
    throw invalid('Nothing to update');
  }
  return runSerializableWrite(async (tx) => {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      trackedWorkspaceExternalId,
      'ADMINISTER',
      tx,
    );
    if (
      !access.ok ||
      (expectedOrganizationExternalId !== undefined &&
        access.membership?.organizationExternalId !==
          expectedOrganizationExternalId)
    ) {
      throw trackedWorkspaceNotFound();
    }

    if (
      request.name !== undefined &&
      access.workspace.ownerOrganizationId !== null
    ) {
      await assertOrganizationProjectNameAvailable(
        tx,
        access.workspace.ownerOrganizationId,
        request.name,
        access.workspace.id,
        !(
          access.workspace.topology === 'MULTI_REPO' &&
          access.workspace.visibility === 'ORGANIZATION' &&
          access.workspace.source === 'MANUAL'
        ),
      );
    }
    const updated = await tx.trackedWorkspace.updateMany({
      where: { id: access.workspace.id, revision: request.revision },
      data: { ...data, revision: { increment: 1 } },
    });
    if (updated.count === 0) {
      throw conflict('The project changed since you last loaded it');
    }
    await writeAudit(tx, {
      organizationId: access.workspace.ownerOrganizationId,
      trackedWorkspaceId: access.workspace.id,
      actorUserId: actor.id,
      eventType: 'DEFINITION_UPDATED',
      changedFields,
    });
    if (typeof data.name === 'string') {
      await recordProjectLifecycleEvent(tx, {
        trackedWorkspaceId: access.workspace.id,
        audienceUserId: null,
        event: {
          type: 'renamed',
          projectId: access.workspace.externalId,
          name: data.name,
          manifestRevision: request.revision + 1,
          at: new Date().toISOString(),
        },
      });
    }
    const project = await loadOrgProjectDetail(
      tx,
      access.workspace.id,
      actor.id,
      true,
      access.capabilities.manageCloud,
    );
    await settleProjectReceipt(options.onCommit, tx, project.id);
    return project;
  }, 'Another change to this project is in progress');
}

export async function replaceGrants(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  request: ReplaceOrgProjectGrantsRequest,
  expectedOrganizationExternalId?: string,
  allowPrincipalGrowth = true,
  options: TrackedWorkspaceMutationOptions = {},
): Promise<OrgProjectDetail> {
  if (
    !Number.isInteger(request.authorizationVersion) ||
    request.authorizationVersion < 1
  ) {
    throw invalid('authorizationVersion must be a positive integer');
  }
  if (!Array.isArray(request.grants)) {
    throw invalid('grants must be an array');
  }
  return runSerializableWrite(async (tx) => {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      trackedWorkspaceExternalId,
      'ADMINISTER',
      tx,
    );
    if (
      !access.ok ||
      (expectedOrganizationExternalId !== undefined &&
        access.membership?.organizationExternalId !==
          expectedOrganizationExternalId)
    ) {
      throw trackedWorkspaceNotFound();
    }
    if (!access.membership || access.workspace.ownerOrganizationId === null) {
      throw invalid('Personal projects have no grants');
    }
    rejectDefaultChatsMutation(access.workspace.purpose);
    const organizationId = access.workspace.ownerOrganizationId;
    await lockGrantOrganization(tx, organizationId);

    const current = await tx.trackedWorkspace.findUnique({
      where: { id: access.workspace.id },
      select: {
        authorizationVersion: true,
        kind: true,
        source: true,
        visibility: true,
        createdByUserId: true,
        repositories: {
          where: { provider: 'GITHUB', ordinal: 0 },
          take: 1,
          select: {
            providerRepoId: true,
            host: true,
            ownerLogin: true,
            repoName: true,
          },
        },
        userGrants: { select: { userId: true, defaultListed: true } },
        teamGrants: { select: { teamId: true } },
        organizationGrants: { select: { id: true } },
      },
    });
    if (
      !current ||
      current.authorizationVersion !== request.authorizationVersion
    ) {
      throw conflict('The project access changed since you last loaded it');
    }
    const grants = await resolveGrantPrincipals(
      tx,
      organizationId,
      request.grants,
    );
    const existingCreatorGrant = current.userGrants.find(
      (grant): boolean => grant.userId === current.createdByUserId,
    );
    if (
      current.source === 'MEMBER' &&
      existingCreatorGrant !== undefined &&
      !grants.users.some(
        (grant): boolean => grant.userId === current.createdByUserId,
      )
    ) {
      grants.users.push({
        userId: existingCreatorGrant.userId,
        defaultListed: existingCreatorGrant.defaultListed,
      });
      if (
        grants.users.length +
          grants.teams.length +
          (grants.organization ? 1 : 0) >
        ORG_PROJECT_LIMITS.grantsPerProject
      ) {
        throw invalid(
          `At most ${ORG_PROJECT_LIMITS.grantsPerProject} grants per project`,
        );
      }
    }
    const currentUsers = new Set(
      current.userGrants.map((grant): number => grant.userId),
    );
    const currentTeams = new Set(
      current.teamGrants.map((grant): number => grant.teamId),
    );
    const hadOrganizationGrant = current.organizationGrants.length > 0;
    const sharesPrivateProject =
      current.visibility === 'PRIVATE' &&
      (grants.organization ||
        grants.teams.length > 0 ||
        grants.users.some((grant) => grant.userId !== current.createdByUserId));
    if (sharesPrivateProject && request.confirmShare !== true) {
      throw new TrackedWorkspaceServiceError(
        409,
        'Confirm sharing this private project',
        'share_confirmation_required',
      );
    }
    if (
      grants.users.some(
        (grant): boolean => currentUsers.has(grant.userId) === false,
      ) ||
      grants.teams.some(
        (grant): boolean => currentTeams.has(grant.teamId) === false,
      ) ||
      // Adding the organization-wide grant is growth like any new principal.
      (grants.organization && !hadOrganizationGrant)
    ) {
      if (!allowPrincipalGrowth) {
        throw trackedWorkspaceNotFound();
      }
    }
    const repository = current.repositories[0];
    if (sharesPrivateProject && current.kind === 'CODE' && repository) {
      const duplicate = await tx.trackedWorkspace.findFirst({
        where: {
          id: { not: access.workspace.id },
          ownerOrganizationId: organizationId,
          kind: 'CODE',
          visibility: 'ORGANIZATION',
          state: { not: 'DELETED' },
          repositories: {
            some: {
              provider: 'GITHUB',
              OR: [
                ...(repository.providerRepoId
                  ? [{ providerRepoId: repository.providerRepoId }]
                  : []),
                {
                  ...(repository.providerRepoId
                    ? { providerRepoId: null }
                    : {}),
                  host: { equals: repository.host, mode: 'insensitive' },
                  ownerLogin: {
                    equals: repository.ownerLogin,
                    mode: 'insensitive',
                  },
                  repoName: {
                    equals: repository.repoName,
                    mode: 'insensitive',
                  },
                },
              ],
            },
          },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new TrackedWorkspaceServiceError(
          409,
          'The organization already has a project for this repository',
          'repository_project_exists',
        );
      }
    }
    const before = await effectiveGrantHolders(tx, access.workspace.id);
    await tx.trackedWorkspaceUserGrant.deleteMany({
      where: { trackedWorkspaceId: access.workspace.id },
    });
    await tx.trackedWorkspaceTeamGrant.deleteMany({
      where: { trackedWorkspaceId: access.workspace.id },
    });
    if (grants.users.length > 0) {
      await tx.trackedWorkspaceUserGrant.createMany({
        data: grants.users.map((grant) => ({
          trackedWorkspaceId: access.workspace.id,
          organizationId,
          userId: grant.userId,
          defaultListed: grant.defaultListed,
          grantedByUserId: actor.id,
        })),
      });
    }
    if (grants.teams.length > 0) {
      await tx.trackedWorkspaceTeamGrant.createMany({
        data: grants.teams.map((grant) => ({
          trackedWorkspaceId: access.workspace.id,
          organizationId,
          teamId: grant.teamId,
          defaultListed: grant.defaultListed,
          grantedByUserId: actor.id,
        })),
      });
    }
    // Kept rather than recreated when it stays, so it keeps its origin.
    if (grants.organization && !hadOrganizationGrant) {
      await tx.trackedWorkspaceOrganizationGrant.create({
        data: {
          trackedWorkspaceId: access.workspace.id,
          organizationId,
          grantedByUserId: actor.id,
        },
      });
    } else if (!grants.organization && hadOrganizationGrant) {
      await tx.trackedWorkspaceOrganizationGrant.deleteMany({
        where: { trackedWorkspaceId: access.workspace.id },
      });
    }
    await resetLostPreferences(tx, access.workspace.id, before);
    if (sharesPrivateProject) {
      await lockOrganizationRecommendations(tx, organizationId, 'shared');
    }
    await tx.trackedWorkspace.update({
      where: { id: access.workspace.id },
      data: {
        authorizationVersion: { increment: 1 },
        ...(sharesPrivateProject ? { visibility: 'ORGANIZATION' } : {}),
      },
    });
    if (sharesPrivateProject) {
      await writeAudit(tx, {
        organizationId,
        trackedWorkspaceId: access.workspace.id,
        actorUserId: actor.id,
        eventType: 'VISIBILITY_CHANGED',
        changedFields: ['visibility'],
      });
    }
    await writeAudit(tx, {
      organizationId,
      trackedWorkspaceId: access.workspace.id,
      actorUserId: actor.id,
      eventType: 'GRANTS_REPLACED',
      changedFields: ['grants'],
    });
    const project = await loadOrgProjectDetail(
      tx,
      access.workspace.id,
      actor.id,
      true,
      sharesPrivateProject
        ? canManageCloud(access.membership.role)
        : access.capabilities.manageCloud,
    );
    await settleProjectReceipt(options.onCommit, tx, project.id);
    return project;
  }, 'Another access change to this project is in progress');
}

export async function setPreference(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  preference: OrgProjectPreference,
  deviceId?: string,
  expectedOrganizationExternalId?: string,
): Promise<OrgProjectSummary> {
  return runSerializableWrite(async (tx) => {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      trackedWorkspaceExternalId,
      'USE',
      tx,
    );
    if (
      !access.ok ||
      (expectedOrganizationExternalId !== undefined &&
        access.membership?.organizationExternalId !==
          expectedOrganizationExternalId)
    ) {
      throw trackedWorkspaceNotFound();
    }
    rejectDefaultChatsMutation(access.workspace.purpose);
    // A member's preference (ADDED / DISMISSED / FOLLOW_DEFAULTS) is a personal
    // use decision, not an organization mutation. Use decisions intentionally
    // create no admin-visible audit events, per:
    // docs/planning/2026-09-07-organization-workspaces/2026-09-04-organization-workspaces/10-resource-context-and-access.md
    await tx.trackedWorkspacePreference.upsert({
      where: {
        trackedWorkspaceId_userId: {
          trackedWorkspaceId: access.workspace.id,
          userId: actor.id,
        },
      },
      create: {
        trackedWorkspaceId: access.workspace.id,
        userId: actor.id,
        preference,
      },
      update: { preference, revision: { increment: 1 } },
    });
    return loadOrgProjectSummary(
      tx,
      access.workspace.id,
      actor.id,
      access.capabilities.administer,
      access.capabilities.manageCloud,
      deviceId,
    );
  }, 'Another change to your listing is in progress');
}

export async function applyLifecycle(
  actor: { id: number },
  trackedWorkspaceExternalId: string,
  request: OrgProjectLifecycleRequest,
  expectedOrganizationExternalId?: string,
  options: TrackedWorkspaceMutationOptions = {},
): Promise<OrgProjectLifecycleResult> {
  if (!Number.isInteger(request.revision) || request.revision < 1) {
    throw invalid('revision must be a positive integer');
  }
  const now = new Date();
  let data: Prisma.TrackedWorkspaceUpdateManyMutationInput;
  let expectedState: 'ACTIVE' | 'ARCHIVED' | undefined;
  switch (request.action) {
    // Every administrator lifecycle action clears the system archive reason
    // (CAN-3413), so the scheduled refresh never restores a project an
    // administrator archived or restored themselves.
    case 'archive':
      data = { state: 'ARCHIVED', archivedAt: now, archiveReason: null };
      expectedState = 'ACTIVE';
      break;
    case 'restore':
      data = { state: 'ACTIVE', archivedAt: null, archiveReason: null };
      expectedState = 'ARCHIVED';
      break;
    case 'delete':
      data = { state: 'DELETED', deletedAt: now, archiveReason: null };
      expectedState = undefined;
      break;
    default:
      throw invalid('Unknown lifecycle action');
  }
  return runSerializableWrite(async (tx) => {
    const access = await resolveTrackedWorkspaceAccess(
      actor,
      trackedWorkspaceExternalId,
      'ADMINISTER',
      tx,
    );
    if (
      !access.ok ||
      (expectedOrganizationExternalId !== undefined &&
        access.membership?.organizationExternalId !==
          expectedOrganizationExternalId)
    ) {
      throw trackedWorkspaceNotFound();
    }
    rejectDefaultChatsMutation(access.workspace.purpose);
    if (
      request.action === 'restore' &&
      access.workspace.ownerOrganizationId !== null
    ) {
      await lockOrganizationRecommendations(
        tx,
        access.workspace.ownerOrganizationId,
        'shared',
      );
    }

    const updated = await tx.trackedWorkspace.updateMany({
      where: {
        id: access.workspace.id,
        revision: request.revision,
        ...(expectedState ? { state: expectedState } : {}),
      },
      data: { ...data, revision: { increment: 1 } },
    });
    if (updated.count === 0) {
      throw conflict('The project changed since you last loaded it');
    }
    await writeAudit(tx, {
      organizationId: access.workspace.ownerOrganizationId,
      trackedWorkspaceId: access.workspace.id,
      actorUserId: actor.id,
      eventType: LIFECYCLE_AUDIT_EVENT[request.action],
      changedFields: ['state'],
    });
    await recordProjectLifecycleEvent(tx, {
      trackedWorkspaceId: access.workspace.id,
      audienceUserId: null,
      event: {
        type: LIFECYCLE_EVENT[request.action],
        projectId: access.workspace.externalId,
        at: now.toISOString(),
      },
    });
    if (request.action === 'delete')
      await orphanProjectMemory(tx, access.workspace.id);
    // Archiving ends the project's shared connections (the proxy refuses an
    // archived project); one no active project uses any more is offered to
    // an owner or admin to disconnect (CAN-6253). Only an offer: nothing
    // else changes here.
    const sharedConnectionsToDisconnect =
      request.action === 'archive' &&
      access.workspace.ownerOrganizationId !== null
        ? await (
            await import('@/lib/shared-connections/organization-connections')
          ).connectionsOnlyArchivedProjectUsed(
            tx,
            actor.id,
            access.workspace.ownerOrganizationId,
            access.workspace.id,
          )
        : [];
    const project = await loadOrgProjectDetail(
      tx,
      access.workspace.id,
      actor.id,
      true,
      access.capabilities.manageCloud,
    );
    await settleProjectReceipt(options.onCommit, tx, project.id);
    return sharedConnectionsToDisconnect.length > 0
      ? { ...project, sharedConnectionsToDisconnect }
      : project;
  }, 'Another change to this project is in progress');
}
