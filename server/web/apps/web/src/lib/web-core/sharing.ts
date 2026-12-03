import 'server-only';
import {
  CORE_SHARING_QUERIES as Q,
  SHARING_ERROR_CODES,
  type SharedByMeChat,
  type SharedChatListParams,
  type SharedWithMeChat,
  type SharedWithMeChatListParams,
  SHARED_WITH_ME_TASK_REVISION,
} from '@canopy/protocol/canopy-core';
import type { SharedContainerSummary } from '@canopy/protocol/shared-containers';
import { decodeKeysetCursor } from '@/lib/pagination/keyset-cursor';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import { prisma } from '@/lib/prisma';
import {
  listOrganizationSharedWithMe,
  listSharedByMe,
} from '@/lib/shared-containers/container-service';
import { organizationSharingPolicyAllowsRecipient } from '@/lib/shared-containers/sharing-policy';
import { resolveOrgProfileOverridesByExternalId } from '@/lib/teams/profile-overrides';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import type { WebCoreSession } from './connections';
import { defineWebCoreOperation, refuse, WebCoreError } from './operations';

/**
 * The cloud chats shared with and by the caller in one organization
 * (CAN-6046), served from the REST shared-container services so both answer
 * the same rows. Browser sessions only; every call authorizes membership
 * again. The lists never claim pending invites: those are worktree shares
 * and become direct grants, which these organization lists never show.
 */

function available(session: WebCoreSession): boolean {
  return session.auth.kind === 'browser' && !session.user.isAnonymous;
}

function mapError(error: unknown): unknown {
  if (error instanceof WebCoreError) return error;
  if (error instanceof TeamServiceError) {
    return error.status === 403
      ? refuse('permission_denied', 'You cannot read this organization.')
      : refuse('not_found', 'Organization not found.');
  }
  if (classifyDatabaseRequestError(error) !== undefined) {
    return refuse('unavailable', 'Share records are temporarily unavailable.', {
      code: SHARING_ERROR_CODES.storeUnavailable,
      retry: { kind: 'same_request' },
      cause: error,
    });
  }
  return error;
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapError(error);
  }
}

/**
 * The REST lists read a malformed cursor as the first page; the catalog
 * refuses it instead.
 */
function listOptions(params: SharedChatListParams) {
  if (
    params.cursor !== undefined &&
    decodeKeysetCursor(params.cursor) === null
  ) {
    throw refuse('invalid_argument', 'The cursor is not valid.');
  }
  return {
    cloudChatsOnly: true,
    ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    ...(params.limit === undefined ? {} : { limit: params.limit }),
  };
}

/** The fields every row has, from the REST summary of a cloud chat share. */
function chatRow(summary: SharedContainerSummary, organizationId: string) {
  if (summary.cloudChatId === undefined) {
    throw new Error('A cloud chat share is missing its chat');
  }
  return {
    containerId: summary.id,
    chatId: summary.cloudChatId,
    organizationId,
  };
}

/**
 * Opening a share, and its owner reading its recipients, apply the
 * organization's sharing policy (requireOrganizationAccess). While it refuses
 * its members shared items, nothing is listed shared with them and no
 * recipient is counted.
 */
async function policyAllowsSharedItems(
  organizationExternalId: string,
): Promise<boolean> {
  const policy = await prisma.organizationConfig.findFirst({
    where: { organization: { externalId: organizationExternalId } },
    select: {
      allowExternalContainerSharing: true,
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  return organizationSharingPolicyAllowsRecipient(policy, false);
}

async function sharedWithMe(
  session: WebCoreSession,
  params: SharedWithMeChatListParams,
): Promise<{ chats: SharedWithMeChat[]; nextCursor: string | null }> {
  const options = listOptions(params);
  if (session.user.status !== 'ACTIVE') {
    throw refuse('permission_denied', 'Account inactive.');
  }
  const { orgId } = await requireMembership(
    session.user.id,
    params.organizationId,
  );
  if (!(await policyAllowsSharedItems(params.organizationId))) {
    return { chats: [], nextCursor: null };
  }
  // The caller's facts come from the session and the membership just checked,
  // not the account loader: that one can write a Personal organization.
  const page = await listOrganizationSharedWithMe(
    {
      id: session.user.id,
      status: 'ACTIVE',
      isAnonymous: session.user.isAnonymous,
      organizationIds: [orgId],
    },
    params.organizationId,
    options,
  );
  const chatIds = page.items.flatMap(({ cloudChatId }) =>
    cloudChatId === undefined ? [] : [cloudChatId],
  );
  const [profiles, chats] = await Promise.all([
    resolveOrgProfileOverridesByExternalId(
      orgId,
      page.items.map(({ owner }) => owner.userId),
    ),
    prisma.cloudChat.findMany({
      where: { externalId: { in: chatIds } },
      select: {
        externalId: true,
        coreAgentSessionId: true,
        protocolVersion: true,
        taskChatExternalId: true,
      },
    }),
  ]);
  const chatById = new Map(chats.map((chat) => [chat.externalId, chat]));
  return {
    chats: page.items.map((summary) => {
      const row = chatRow(summary, params.organizationId);
      const chat = chatById.get(row.chatId);
      const profile = profiles.get(summary.owner.userId);
      const image = profile ? profile.image : summary.owner.image;
      return {
        ...row,
        title: summary.title,
        createdAt: summary.createdAt,
        capabilities: [...summary.capabilities],
        owner: {
          userId: summary.owner.userId,
          name: profile?.name ?? summary.owner.name,
          ...(image ? { image } : {}),
        },
        ...(summary.cloudWorkspace
          ? { workspace: { ...summary.cloudWorkspace } }
          : {}),
        // The scope the recipient's chat operations name (CAN-6924).
        ...(params.revision === SHARED_WITH_ME_TASK_REVISION &&
        chat !== undefined
          ? { worktreeId: chat.taskChatExternalId ?? chat.externalId }
          : {}),
        // Core writes the session ID once it provisions the chat.
        sessionId: chat?.coreAgentSessionId ? chat.coreAgentSessionId : null,
        protocolVersion: chat?.protocolVersion === 2 ? 2 : 1,
      };
    }),
    nextCursor: page.nextCursor,
  };
}

async function sharedByMe(
  session: WebCoreSession,
  params: SharedChatListParams,
): Promise<{ chats: SharedByMeChat[]; nextCursor: string | null }> {
  const page = await listSharedByMe(
    session.user,
    params.organizationId,
    listOptions(params),
  );
  // One grouped count per page, over the rows the recipients list returns.
  const [counts, counted] = await Promise.all([
    prisma.sharedContainer.findMany({
      where: { externalId: { in: page.items.map(({ id }) => id) } },
      select: {
        externalId: true,
        _count: {
          select: { grants: true, pendingInvites: true, dismissals: true },
        },
      },
    }),
    policyAllowsSharedItems(params.organizationId),
  ]);
  const countById = new Map(
    counts.map(({ externalId, _count }) => [
      externalId,
      _count.grants + _count.pendingInvites + _count.dismissals,
    ]),
  );
  return {
    chats: page.items.map((summary) => ({
      ...chatRow(summary, params.organizationId),
      recipientCount: counted ? (countById.get(summary.id) ?? 0) : 0,
    })),
    nextCursor: page.nextCursor,
  };
}

const SHARED_WITH_ME = Q['core.sharing.chats.sharedWithMe.list'];
const SHARED_BY_ME = Q['core.sharing.chats.sharedByMe.list'];

export const WEB_CORE_SHARING_OPERATIONS = {
  'core.sharing.chats.sharedWithMe.list': defineWebCoreOperation(
    'core.sharing.chats.sharedWithMe.list',
    SHARED_WITH_ME,
    ({ session, params }) => guarded(() => sharedWithMe(session, params)),
    available,
  ),
  'core.sharing.chats.sharedByMe.list': defineWebCoreOperation(
    'core.sharing.chats.sharedByMe.list',
    SHARED_BY_ME,
    ({ session, params }) => guarded(() => sharedByMe(session, params)),
    available,
  ),
};
