import { randomBytes } from 'node:crypto';
import type {
  CreateSharedContainerLinkRequest,
  CreateSharedContainerLinkResult,
  SharedContainerLink,
  SharedContainerLinkAudience,
  SharedContainerLinkClaimResult,
  SharedContainerLinkContents,
  SharedContainerLinkLanding,
} from '@canopy/protocol/shared-containers';
import {
  MAX_SHARED_CONTAINER_STAGE_REQUEST_BYTES,
  SHARED_CONTAINER_EXTERNAL_SHARING_DISABLED_ERROR_CODE,
  SHARED_CONTAINER_LINK_TOKEN_PATTERN,
  isAnySharedContainerRevisionLayout,
  sharedContainerLinkPath,
} from '@canopy/protocol/shared-containers';
import {
  canPublishSharedResource,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { isSharedContainerExternalSharingEnabled } from '@/lib/feature-flags/shared-container-external-sharing';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { Prisma } from '../../../generated/client';
import { unwrapSharedContainerArtifactKey } from './artifact-key-service';
import { containerAnchorKey } from './container-anchor';
import {
  resolveContainerAccess,
  sharingPolicyProhibitsArtifactTransfer,
} from './container-auth';
import { CONTAINER_INCLUDE } from './container-relations';
import { authorizeOrg, toSummary } from './container-service';
import { lockAuthorizedSourceWorktree } from './grant-service';
import { SharedContainerServiceError } from './shared-container-errors';
import { readSharedContainerArtifact } from './storage/shared-container-storage';
import {
  INVITE_EMAIL_RATE_LIMIT,
  INVITE_EMAIL_RATE_WINDOW_MS,
} from '@/lib/invite-service';
import { isUuid } from '@/lib/uuid';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';

const LINK_INCLUDE = {
  container: { include: CONTAINER_INCLUDE },
  createdByUser: {
    include: {
      // personal-org-memberships: authorization -- Container owner authorization retains all live memberships.
      organizationUsers: {
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { externalId: true, organizationId: true },
          },
        },
      },
    },
  },
} as const;

type LinkRecord = Prisma.SharedContainerLinkGetPayload<{
  include: typeof LINK_INCLUDE;
}>;
type ContainerRecord = LinkRecord['container'];

function linkResponse(
  link: Pick<LinkRecord, 'audience' | 'token'>,
): SharedContainerLink {
  return { audience: link.audience, url: sharedContainerLinkPath(link.token) };
}

function ownerFeaturePrincipal(link: LinkRecord): CurrentCanopyApiUser {
  const owner = link.createdByUser;
  const organizationContext = projectUserOrganizationContext(owner);
  return {
    id: owner.id,
    externalId: owner.externalId,
    name: owner.name,
    email: owner.email,
    image: owner.image,
    role: owner.role,
    status: owner.status,
    ...organizationContext,
    apiKeyId: 0,
    apiKeySource: 'MANUAL',
    isAnonymous: owner.isAnonymous,
    isServiceAccount: owner.isServiceAccount,
  };
}

async function assertFeatureEnabled(user: CurrentCanopyApiUser): Promise<void> {
  if (!(await isSharedContainerExternalSharingEnabled(user))) {
    throw new SharedContainerServiceError(404, 'Not found');
  }
}

async function organizationAllowsExternalSharing(
  client: Pick<Prisma.TransactionClient, 'organizationConfig'>,
  organizationId: number,
): Promise<boolean> {
  const config = await client.organizationConfig.findUnique({
    where: { organizationId },
    select: { allowExternalContainerSharing: true },
  });
  return config?.allowExternalContainerSharing === true;
}

async function assertLinkPolicy(
  link: LinkRecord,
  client: Pick<Prisma.TransactionClient, 'organizationConfig'>,
): Promise<void> {
  await assertFeatureEnabled(ownerFeaturePrincipal(link));
  if (link.container.organizationId === null) return;
  // A link with no resolvable owner organization fails closed.
  if (!link.container.ownerMembership?.organization.externalId) {
    throw new SharedContainerServiceError(
      404,
      'Shared-container link not found',
    );
  }
  const config = await client.organizationConfig.findUnique({
    where: { organizationId: link.container.organizationId },
    select: {
      allowExternalContainerSharing: true,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  if (sharingPolicyProhibitsArtifactTransfer(config)) {
    throw new SharedContainerServiceError(
      404,
      'Shared-container link not found',
    );
  }
  if (
    link.audience === 'ANYONE' &&
    config?.allowExternalContainerSharing !== true
  ) {
    throw new SharedContainerServiceError(
      403,
      'External sharing is disabled for this organization',
      SHARED_CONTAINER_EXTERNAL_SHARING_DISABLED_ERROR_CODE,
    );
  }
}

async function ownedContainer(
  user: CurrentCanopyApiUser,
  containerId: string,
): Promise<ContainerRecord> {
  const access = await resolveContainerAccess(user, containerId);
  if (!access.isOwner) {
    throw new SharedContainerServiceError(
      403,
      'Only the owner can manage links',
    );
  }
  if (access.container.containerType === 'CLOUD_CHAT') {
    throw new SharedContainerServiceError(
      400,
      'Cloud chat link sharing is not supported',
    );
  }
  return access.container as ContainerRecord;
}

async function assertAudienceAllowed(
  user: CurrentCanopyApiUser,
  container: ContainerRecord,
  audience: SharedContainerLinkAudience,
  client: Pick<Prisma.TransactionClient, 'organizationConfig'> = prisma,
): Promise<void> {
  await assertFeatureEnabled(user);
  if (audience === 'ORGANIZATION' && container.organizationId === null) {
    throw new SharedContainerServiceError(
      400,
      'Organization link sharing requires an organization-owned container',
    );
  }
  if (
    audience === 'ANYONE' &&
    container.organizationId !== null &&
    !(await organizationAllowsExternalSharing(client, container.organizationId))
  ) {
    throw new SharedContainerServiceError(
      403,
      'External sharing is disabled for this organization',
      SHARED_CONTAINER_EXTERNAL_SHARING_DISABLED_ERROR_CODE,
    );
  }
}

export async function createContainerLink(
  user: CurrentCanopyApiUser,
  request: CreateSharedContainerLinkRequest,
): Promise<CreateSharedContainerLinkResult> {
  if (
    request.organizationId
      ? !canPublishSharedResource(user)
      : user.status !== 'ACTIVE' || isGuestPrincipal(user)
  ) {
    throw new SharedContainerServiceError(
      403,
      'You do not have permission to publish shared resources',
    );
  }
  if (!isUuid(request.worktreeId)) {
    throw new SharedContainerServiceError(404, 'Source worktree not found');
  }
  const membership = request.organizationId
    ? await authorizeOrg(user.id, request.organizationId)
    : null;
  const worktree = await prisma.worktree.findFirst({
    where: {
      externalId: request.worktreeId,
      createdByUserId: user.id,
      OR: [
        { ownerType: 'USER', ownerUserId: user.id },
        {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: membership?.orgId ?? -1,
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeam: {
            organizationId: membership?.orgId ?? -1,
            users: { some: { userId: user.id } },
          },
        },
      ],
    },
    select: { id: true },
  });
  if (!worktree) {
    throw new SharedContainerServiceError(404, 'Source worktree not found');
  }

  return prisma.$transaction(async (tx) => {
    const workspaceType = await lockAuthorizedSourceWorktree(
      tx,
      worktree.id,
      membership?.orgId ?? null,
      user.id,
    );
    const container = await tx.sharedContainer.upsert({
      where: { worktreeId: worktree.id },
      create: {
        containerType:
          workspaceType === 'COWORK' ? 'COWORK_WORK_ENTRY' : 'CODE_WORKTREE',
        worktreeId: worktree.id,
        organizationId: membership?.orgId ?? null,
        ownerUserId: user.id,
      },
      update: {},
      include: CONTAINER_INCLUDE,
    });
    if (
      container.ownerUserId !== user.id ||
      container.organizationId !== (membership?.orgId ?? null)
    ) {
      throw new SharedContainerServiceError(
        409,
        'Source worktree is already shared with another owner scope',
      );
    }
    await assertAudienceAllowed(user, container, request.audience, tx);
    const link = await tx.sharedContainerLink.upsert({
      where: { containerId: container.id },
      create: {
        containerId: container.id,
        token: newToken(),
        audience: request.audience,
        organizationId:
          request.audience === 'ORGANIZATION' ? container.organizationId : null,
        createdByUserId: user.id,
      },
      update: {},
    });
    return {
      container: toSummary(container, ['VIEW'], request.organizationId),
      link: linkResponse(link),
    };
  });
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export async function getContainerLink(
  user: CurrentCanopyApiUser,
  containerId: string,
): Promise<SharedContainerLink | null> {
  const container = await ownedContainer(user, containerId);
  if (!(await isSharedContainerExternalSharingEnabled(user))) return null;
  const link = await prisma.sharedContainerLink.findUnique({
    where: { containerId: container.id },
  });
  return link ? linkResponse(link) : null;
}

export async function setContainerLink(
  user: CurrentCanopyApiUser,
  containerId: string,
  audience: SharedContainerLinkAudience,
): Promise<SharedContainerLink> {
  const container = await ownedContainer(user, containerId);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM shared_containers WHERE id = ${container.id} FOR UPDATE
    `);
    const previous = await tx.sharedContainerLink.findUnique({
      where: { containerId: container.id },
    });
    await assertAudienceAllowed(user, container, audience, tx);
    const link = await tx.sharedContainerLink.upsert({
      where: { containerId: container.id },
      create: {
        containerId: container.id,
        token: newToken(),
        audience,
        organizationId:
          audience === 'ORGANIZATION' ? container.organizationId : null,
        createdByUserId: user.id,
      },
      update: {
        audience,
        organizationId:
          audience === 'ORGANIZATION' ? container.organizationId : null,
      },
    });
    if (previous?.audience === 'ANYONE' && audience === 'ORGANIZATION') {
      await tx.sharedContainerGrant.deleteMany({
        where: { viaLinkId: previous.id, audience: 'DIRECT' },
      });
      // A removed via-link share must not be restorable past the narrowing.
      await tx.sharedContainerDismissal.deleteMany({
        where: { viaLinkId: previous.id, audience: 'DIRECT' },
      });
    }
    return linkResponse(link);
  });
}

export async function resetContainerLink(
  user: CurrentCanopyApiUser,
  containerId: string,
): Promise<SharedContainerLink> {
  const container = await ownedContainer(user, containerId);
  await assertFeatureEnabled(user);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM shared_containers WHERE id = ${container.id} FOR UPDATE
    `);
    const existing = await tx.sharedContainerLink.findUnique({
      where: { containerId: container.id },
    });
    if (!existing) {
      throw new SharedContainerServiceError(
        404,
        'Shared-container link not found',
      );
    }
    await assertAudienceAllowed(user, container, existing.audience);
    await tx.sharedContainerLink.delete({ where: { id: existing.id } });
    const replacement = await tx.sharedContainerLink.create({
      data: {
        containerId: container.id,
        token: newToken(),
        audience: existing.audience,
        organizationId: existing.organizationId,
        createdByUserId: user.id,
      },
    });
    return linkResponse(replacement);
  });
}

export async function removeContainerLink(
  user: CurrentCanopyApiUser,
  containerId: string,
): Promise<void> {
  const container = await ownedContainer(user, containerId);
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM shared_containers WHERE id = ${container.id} FOR UPDATE
    `);
    const existing = await tx.sharedContainerLink.findUnique({
      where: { containerId: container.id },
    });
    if (existing)
      await tx.sharedContainerLink.delete({ where: { id: existing.id } });
  });
}

function isActiveRegistered(
  user: CurrentCanopyApiUser | undefined,
): user is CurrentCanopyApiUser {
  return user?.status === 'ACTIVE' && !user.isAnonymous;
}

async function activeOrganizationMember(
  client: Pick<Prisma.TransactionClient, 'organizationUser'>,
  organizationId: number,
  userId: number,
): Promise<boolean> {
  const membership = await client.organizationUser.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    include: { user: { select: { status: true, isAnonymous: true } } },
  });
  return (
    membership?.user.status === 'ACTIVE' &&
    membership.user.isAnonymous === false
  );
}

const log = loggerFor('shared-containers/link');

/**
 * Throw the 503 for an unreadable share summary, leaving the cause in the log:
 * the response carries only the generic message. Ids and a fixed reason only;
 * a parse error's message quotes the content, so it is never logged.
 */
function summaryUnavailable(
  reason: 'too_large' | 'invalid_json' | 'invalid_layout',
  ids: { revisionId: string; artifactId: string },
): never {
  log.warn('share_summary_unavailable', { reason, ...ids });
  throw new SharedContainerServiceError(503, 'Share summary is unavailable');
}

async function linkContents(link: LinkRecord): Promise<{
  contents: SharedContainerLinkContents;
  lastPublishedAt?: string;
}> {
  const revision = await prisma.sharedContainerRevision.findFirst({
    where: { containerId: link.container.id },
    orderBy: { revision: 'desc' },
    select: {
      externalId: true,
      createdAt: true,
      artifacts: {
        select: {
          artifactId: true,
          path: true,
          representation: true,
          encryptedDataKey: true,
          encryptionKeyVersion: true,
          objectSizeBytes: true,
          objectKey: true,
        },
      },
    },
  });
  const empty: SharedContainerLinkContents = {
    repositoryCount: 0,
    repositoryNames: [],
    chatCount: 0,
    fileCount: 0,
  };
  if (!revision) return { contents: empty };
  const chatCount = revision.artifacts.filter((artifact) =>
    /^chats\/[^/]+\.json$/.test(artifact.path),
  ).length;
  const layoutArtifact = revision.artifacts.find(
    (artifact) => artifact.path === 'container.json',
  );
  if (!layoutArtifact) {
    return {
      contents: { ...empty, chatCount },
      lastPublishedAt: revision.createdAt.toISOString(),
    };
  }
  const summaryIds = {
    revisionId: revision.externalId,
    artifactId: layoutArtifact.artifactId,
  };
  if (
    layoutArtifact.objectSizeBytes >
    BigInt(MAX_SHARED_CONTAINER_STAGE_REQUEST_BYTES)
  ) {
    summaryUnavailable('too_large', summaryIds);
  }
  const key = unwrapSharedContainerArtifactKey({
    containerAnchorKey: containerAnchorKey(link.container),
    containerId: link.container.externalId.toLowerCase(),
    revisionId: revision.externalId,
    artifactId: layoutArtifact.artifactId,
    representation: layoutArtifact.representation,
    encryptedDataKey: layoutArtifact.encryptedDataKey,
    encryptionKeyVersion: layoutArtifact.encryptionKeyVersion,
  });
  const raw = await readSharedContainerArtifact({
    objectKey: layoutArtifact.objectKey,
    dataKey: key.dataKey,
    aad: key.aad,
    maxPlaintextBytes: MAX_SHARED_CONTAINER_STAGE_REQUEST_BYTES,
  });
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    summaryUnavailable('invalid_json', summaryIds);
  }
  if (!isAnySharedContainerRevisionLayout(value)) {
    summaryUnavailable('invalid_layout', summaryIds);
  }
  const repositoryNames = value.repositories.map((repo) => repo.repoName);
  const repositoryFileCount = value.repositories.reduce(
    (count, repo) =>
      count +
      repo.files.length +
      ('committedFiles' in repo ? (repo.committedFiles?.length ?? 0) : 0),
    0,
  );
  return {
    contents: {
      repositoryCount: repositoryNames.length,
      repositoryNames,
      chatCount,
      fileCount: repositoryFileCount + value.files.length,
    },
    lastPublishedAt: revision.createdAt.toISOString(),
  };
}

export async function resolveLinkLanding(
  token: string,
  viewer?: CurrentCanopyApiUser,
): Promise<SharedContainerLinkLanding | null> {
  if (!SHARED_CONTAINER_LINK_TOKEN_PATTERN.test(token)) return null;
  const link = await prisma.sharedContainerLink.findUnique({
    where: { token },
    include: LINK_INCLUDE,
  });
  if (!link || link.container.containerType === 'CLOUD_CHAT') return null;
  try {
    await assertLinkPolicy(link, prisma);
  } catch (error) {
    if (error instanceof SharedContainerServiceError) return null;
    throw error;
  }
  if (link.audience === 'ORGANIZATION') {
    if (!isActiveRegistered(viewer)) return { state: 'sign-in-required' };
    if (
      link.organizationId === null ||
      !(await activeOrganizationMember(prisma, link.organizationId, viewer.id))
    ) {
      return { state: 'not-eligible' };
    }
  }
  const viewerIsRegistered = isActiveRegistered(viewer);
  const existingGrant = viewerIsRegistered
    ? await prisma.sharedContainerGrant.findUnique({
        where: {
          containerId_recipientUserId: {
            containerId: link.container.id,
            recipientUserId: viewer.id,
          },
        },
        select: { audience: true },
      })
    : null;
  const existingAccessAudience =
    viewerIsRegistered && viewer.id === link.container.ownerUserId
      ? link.container.organizationId !== null
        ? 'ORGANIZATION'
        : 'DIRECT'
      : existingGrant?.audience;
  const publication = await linkContents(link);
  return {
    state: 'ready',
    audience: link.audience,
    title: link.container.title,
    containerType: link.container.containerType,
    owner: {
      userId: link.container.ownerUser.externalId,
      name: link.container.ownerUser.name,
      ...(link.container.ownerUser.image
        ? { image: link.container.ownerUser.image }
        : {}),
    },
    ...(link.container.ownerMembership
      ? {
          organizationName: link.container.ownerMembership.organization.name,
        }
      : {}),
    ...publication,
    ...(viewer === undefined
      ? {}
      : {
          eligible: viewerIsRegistered,
          alreadyHasAccess:
            viewer?.id === link.container.ownerUserId || existingGrant !== null,
          ...(existingAccessAudience !== undefined
            ? {
                existingAccess: claimResult(
                  link.container,
                  existingAccessAudience,
                ),
              }
            : {}),
        }),
  };
}

function claimResult(
  container: ContainerRecord,
  audience: 'ORGANIZATION' | 'DIRECT',
): SharedContainerLinkClaimResult {
  return {
    id: container.externalId,
    ...(container.ownerMembership
      ? {
          organizationId: container.ownerMembership.organization.externalId,
          organizationName: container.ownerMembership.organization.name,
        }
      : {}),
    ownerUserId: container.ownerUser.externalId,
    owner: {
      userId: container.ownerUser.externalId,
      name: container.ownerUser.name,
      ...(container.ownerUser.image
        ? { image: container.ownerUser.image }
        : {}),
    },
    access: audience === 'DIRECT' ? 'direct' : 'organization',
    ...(container.worktree
      ? { worktreeId: container.worktree.externalId }
      : {}),
    backend: 'desktop',
    containerType: container.containerType,
  };
}

export async function claimContainerLink(
  user: CurrentCanopyApiUser,
  token: string,
): Promise<SharedContainerLinkClaimResult> {
  if (!isActiveRegistered(user)) {
    throw new SharedContainerServiceError(403, 'Sign in is required');
  }
  if (!SHARED_CONTAINER_LINK_TOKEN_PATTERN.test(token)) {
    throw new SharedContainerServiceError(
      404,
      'Shared-container link not found',
    );
  }
  await assertFeatureEnabled(user);
  const policyLink = await prisma.sharedContainerLink.findUnique({
    where: { token },
    include: LINK_INCLUDE,
  });
  if (!policyLink || policyLink.container.containerType === 'CLOUD_CHAT') {
    throw new SharedContainerServiceError(
      404,
      'Shared-container link not found',
    );
  }
  await assertLinkPolicy(policyLink, prisma);
  return prisma.$transaction(async (tx) => {
    const containerLocked = await tx.$queryRaw<Array<{ id: number }>>(
      Prisma.sql`
        SELECT id FROM shared_containers
        WHERE id = ${policyLink.container.id}
        FOR UPDATE
      `,
    );
    if (containerLocked.length !== 1) {
      throw new SharedContainerServiceError(
        404,
        'Shared-container link not found',
      );
    }
    const locked = await tx.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT id FROM shared_container_links WHERE token = ${token} FOR UPDATE
    `);
    if (locked.length !== 1) {
      throw new SharedContainerServiceError(
        404,
        'Shared-container link not found',
      );
    }
    const link = await tx.sharedContainerLink.findUnique({
      where: { token },
      include: LINK_INCLUDE,
    });
    if (!link || link.container.containerType === 'CLOUD_CHAT') {
      throw new SharedContainerServiceError(
        404,
        'Shared-container link not found',
      );
    }
    // The landing reports `alreadyHasAccess` for the owner and Open still
    // claims, so the owner's claim must never mint a self-grant or count as
    // a link join.
    if (link.container.ownerUserId === user.id) {
      return claimResult(
        link.container,
        link.container.organizationId !== null ? 'ORGANIZATION' : 'DIRECT',
      );
    }
    const isMember =
      link.container.organizationId !== null &&
      (await activeOrganizationMember(
        tx,
        link.container.organizationId,
        user.id,
      ));
    if (link.audience === 'ORGANIZATION' && !isMember) {
      throw new SharedContainerServiceError(403, 'Not eligible for this link');
    }
    const grantAudience = isMember ? 'ORGANIZATION' : 'DIRECT';
    const where = {
      containerId_recipientUserId: {
        containerId: link.container.id,
        recipientUserId: user.id,
      },
    };
    const existing = await tx.sharedContainerGrant.findUnique({ where });
    if (existing) return claimResult(link.container, existing.audience);

    const since = new Date(Date.now() - INVITE_EMAIL_RATE_WINDOW_MS);
    const [userClaims, tokenClaims] = await Promise.all([
      tx.sharedContainerGrant.count({
        where: {
          recipientUserId: user.id,
          viaLinkId: { not: null },
          createdAt: { gte: since },
        },
      }),
      tx.sharedContainerGrant.count({
        where: { viaLinkId: link.id, createdAt: { gte: since } },
      }),
    ]);
    if (
      userClaims >= INVITE_EMAIL_RATE_LIMIT ||
      tokenClaims >= INVITE_EMAIL_RATE_LIMIT
    ) {
      throw new SharedContainerServiceError(
        429,
        'Too many link claims. Try again later.',
      );
    }
    const created = await tx.sharedContainerGrant.createMany({
      data: {
        containerId: link.container.id,
        organizationId: isMember ? link.container.organizationId : null,
        audience: grantAudience,
        recipientUserId: user.id,
        capabilities: ['VIEW'],
        viaLinkId: link.id,
      },
      skipDuplicates: true,
    });
    if (created.count === 1) {
      await tx.sharedContainer.update({
        where: { id: link.container.id },
        data: { linkJoinCount: { increment: 1 } },
      });
    }
    const grant = await tx.sharedContainerGrant.findUnique({ where });
    if (!grant) {
      throw new SharedContainerServiceError(
        409,
        'Concurrent shared-container link claim conflicted',
      );
    }
    return claimResult(link.container, grant.audience);
  });
}
