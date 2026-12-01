import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import { isUuid } from '@/lib/uuid';
import { CONTAINER_INCLUDE } from './container-relations';
import {
  organizationSharingPolicyAllowsRecipient,
  sharingPolicyProhibitsArtifactTransfer,
} from './sharing-policy';
import {
  cloudChatRecipientUserWhere,
  evaluateCloudChatOwnerEligibility,
} from './cloud-chat-eligibility';

export { sharingPolicyProhibitsArtifactTransfer } from './sharing-policy';

type ContainerForAccess = NonNullable<
  Awaited<ReturnType<typeof findContainerForAccess>>
>;

/** The grant-shaped fields the recipient evaluator reads. */
export interface RecipientGrantShape {
  audience?: 'ORGANIZATION' | 'DIRECT';
  capabilities: readonly ('VIEW' | 'PROMPT')[];
}

function findContainerForAccess(containerExternalId: string) {
  return prisma.sharedContainer.findFirst({
    where: { externalId: containerExternalId },
    include: CONTAINER_INCLUDE,
  });
}

async function isActiveRegistered(userId: number): Promise<boolean> {
  const principal = await prisma.user.findUnique({
    where: { id: userId },
    select: { status: true, isAnonymous: true },
  });
  return principal?.status === 'ACTIVE' && principal.isAnonymous === false;
}

async function requireOrganizationAccess(
  userId: number,
  container: ContainerForAccess,
  organizationExternalId: string | undefined,
  requireExternalSharing: boolean,
  requireCurrentMembership = true,
): Promise<boolean> {
  if (!container.organizationId || !organizationExternalId) return false;
  if (requireCurrentMembership) {
    try {
      await requireMembership(userId, organizationExternalId);
    } catch (error) {
      if (error instanceof TeamServiceError) return false;
      throw error;
    }
  }
  const config = await prisma.organizationConfig.findUnique({
    where: { organizationId: container.organizationId },
    select: {
      allowExternalContainerSharing: true,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  return organizationSharingPolicyAllowsRecipient(
    config,
    requireExternalSharing,
  );
}

/**
 * Container-level half of access resolution: the id, the row, the
 * organization hint, CLOUD_CHAT eligibility, and the owner branch. A non-owner
 * caller gets `ownerAccess: null` and must still pass `authorizeRecipientGrant`.
 */
async function loadContainerForAccess(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  containerExternalId: string,
  organizationHint?: number | string,
) {
  if (!isUuid(containerExternalId)) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  const container = await findContainerForAccess(containerExternalId);
  if (!container) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }

  const organizationExternalId =
    container.ownerMembership?.organization?.externalId ??
    (typeof organizationHint === 'string' ? organizationHint : undefined);
  // A present hint must match the container row. A personal container has no
  // organization, so any hint is a mismatch; echoing it back would let the
  // response claim an owning organization the container does not have.
  if (
    organizationHint !== undefined &&
    (container.organizationId === null ||
      (typeof organizationHint === 'number'
        ? container.organizationId !== organizationHint
        : organizationExternalId !== organizationHint))
  ) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }

  if (
    container.containerType === 'CLOUD_CHAT' &&
    (!container.cloudChat ||
      container.cloudChat.provisioningState !== 'READY' ||
      container.cloudChat.archivedAt !== null ||
      container.cloudChat.purgedAt !== null ||
      container.cloudChat.workspace.archivedAt !== null ||
      container.cloudChat.workspace.purgedAt !== null ||
      container.organizationId === null ||
      !container.ownerMembership ||
      evaluateCloudChatOwnerEligibility(
        {
          id: container.ownerUserId,
          ...container.ownerMembership.user,
          organizationIds: [container.organizationId],
        },
        container.organizationId,
      ) !== 'eligible')
  ) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }

  if (container.ownerUserId !== user.id) {
    return { container, organizationExternalId, ownerAccess: null };
  }
  const authorized =
    container.organizationId === null
      ? await isActiveRegistered(user.id)
      : await requireOrganizationAccess(
          user.id,
          container,
          organizationExternalId,
          false,
        );
  if (!authorized) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  return {
    container,
    organizationExternalId,
    ownerAccess: {
      container,
      capabilities: ['VIEW'] as const,
      isOwner: true,
      access:
        container.organizationId === null
          ? ('direct' as const)
          : ('organization' as const),
    },
  };
}

/**
 * Grant-shaped half of access resolution: VIEW capability, an active
 * registered principal, and the membership, external-sharing, and
 * sharing-policy checks the grant's audience requires.
 */
async function authorizeRecipientGrant(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  container: ContainerForAccess,
  organizationExternalId: string | undefined,
  grant: RecipientGrantShape | null,
) {
  if (!grant || !grant.capabilities.includes('VIEW')) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  const authorized =
    grant.audience === 'DIRECT'
      ? (await isActiveRegistered(user.id)) &&
        (container.organizationId === null ||
          (await requireOrganizationAccess(
            user.id,
            container,
            organizationExternalId,
            true,
            false,
          )))
      : (await isActiveRegistered(user.id)) &&
        (await requireOrganizationAccess(
          user.id,
          container,
          organizationExternalId,
          false,
        ));
  if (!authorized) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  return {
    container,
    capabilities: grant.capabilities,
    isOwner: false,
    access:
      grant.audience === 'DIRECT'
        ? ('direct' as const)
        : ('organization' as const),
  };
}

export async function resolveContainerAccess(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  containerExternalId: string,
  organizationHint?: number | string,
) {
  const { container, organizationExternalId, ownerAccess } =
    await loadContainerForAccess(user, containerExternalId, organizationHint);
  if (ownerAccess) return ownerAccess;

  const grant =
    container.containerType === 'CLOUD_CHAT'
      ? await prisma.sharedContainerGrant.findFirst({
          where: {
            containerId: container.id,
            audience: 'ORGANIZATION',
            recipientUserId: user.id,
            recipientMembership: {
              is: {
                user: cloudChatRecipientUserWhere(
                  container.organizationId!,
                  container.ownerUserId,
                ),
              },
            },
          },
        })
      : // Worktree authorization keeps its unique-key lookup unchanged.
        await prisma.sharedContainerGrant.findUnique({
          where: {
            containerId_recipientUserId: {
              containerId: container.id,
              recipientUserId: user.id,
            },
          },
        });
  return authorizeRecipientGrant(
    user,
    container,
    organizationExternalId,
    grant,
  );
}

/** The tombstone fields restore and the dismissed listing authorize over. */
export interface DismissalForAccess extends RecipientGrantShape {
  recipientUserId: number;
  container: { externalId: string };
}

/**
 * Authorizes a dismissal tombstone exactly as the live grant it snapshots
 * would be authorized now. A tombstone carries no access by itself, so a stale
 * snapshot can never grant more than a fresh share with the same fields.
 * Cloud chats are never tombstoned and an owner never holds one; both deny.
 */
export async function resolveDismissedContainerAccess(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  tombstone: DismissalForAccess,
  organizationHint?: number | string,
) {
  if (tombstone.recipientUserId !== user.id) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  const { container, organizationExternalId, ownerAccess } =
    await loadContainerForAccess(
      user,
      tombstone.container.externalId,
      organizationHint,
    );
  if (ownerAccess || container.containerType === 'CLOUD_CHAT') {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
  return authorizeRecipientGrant(
    user,
    container,
    organizationExternalId,
    tombstone,
  );
}

export async function assertOrganizationAllowsArtifactTransfer(
  organizationId: number,
): Promise<void> {
  const config = await prisma.organizationConfig.findUnique({
    where: { organizationId },
    select: {
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  if (sharingPolicyProhibitsArtifactTransfer(config)) {
    throw new SharedResourceAuthError(404, 'Shared container not found');
  }
}

export async function isContainerStillAuthorized(
  userId: number,
  organizationExternalId: string | undefined,
  containerExternalId: string,
): Promise<boolean> {
  if (!isUuid(containerExternalId)) return false;
  try {
    await resolveContainerAccess(
      { id: userId },
      containerExternalId,
      organizationExternalId,
    );
    return true;
  } catch (error) {
    if (
      error instanceof TeamServiceError ||
      error instanceof SharedResourceAuthError
    )
      return false;
    throw error;
  }
}

const AUTH_TTL_MS = 20_000;

/** Per-connection affirmative-only auth memo, shorter than the 25s keepalive. */
export function createContainerAccessRevalidator(
  userId: number,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  reauthenticate: () => Promise<boolean>,
  nowMs: () => number = () => Date.now(),
): () => Promise<boolean> {
  let authorizedUntil = 0;
  return async () => {
    if (nowMs() < authorizedUntil) return true;
    if (!(await reauthenticate())) return false;
    const authorized = await isContainerStillAuthorized(
      userId,
      organizationExternalId,
      containerExternalId,
    );
    if (authorized) authorizedUntil = nowMs() + AUTH_TTL_MS;
    return authorized;
  };
}

/**
 * Per-connection auth memo for the account-wide shared-with-me signal stream.
 *
 * The originating bearer identity is the whole authorization surface here:
 * `ownerPredicate` in `sse-core.ts` restricts every read to rows whose
 * `owner_user_id` is this user, and a shared-container row enters that bucket
 * only because a grant names the user. Do not apply CLOUD_CHAT eligibility or
 * require an existing grant here: a user with zero grants is exactly who must
 * keep this stream open so their first invitation can arrive. The pull
 * triggered by this signal enforces container-specific eligibility,
 * organization membership, and billing.
 *
 * A chat owner's event stream uses it too: only their own session can end it
 * (CAN-7895).
 */
export function createSharedWithMeAccessRevalidator(
  userId: number,
  reauthenticate: () => Promise<Pick<CurrentCanopyApiUser, 'id'> | null>,
  nowMs: () => number = () => Date.now(),
): () => Promise<boolean> {
  let authorizedUntil = 0;
  return async () => {
    if (nowMs() < authorizedUntil) return true;
    const refreshed = await reauthenticate();
    const authorized = refreshed?.id === userId;
    if (authorized) authorizedUntil = nowMs() + AUTH_TTL_MS;
    return authorized;
  };
}
