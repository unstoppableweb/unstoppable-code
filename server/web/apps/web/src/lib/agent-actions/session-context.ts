import {
  NARROWEST_DELEGATED_CHILD_GRANT,
  type DelegatedChildGrant,
} from '@canopy/agent-actions';
import { getCoreFacade } from '@/lib/agentic-core/core-facade';
import { resolveBrandById } from '@/lib/brand';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { findCloudChatContainer } from '@/lib/cloud/cloud-chat-access';
import { findCloudChatTurnAttributionActor } from '@/lib/cloud/cloud-chat-turn-authors';
import { getOwnedChat, type OwnedChat } from '@/lib/cloud/cloud-service';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import { isCloudAgentActionsEnabledForApiUser } from '@/lib/feature-flags/cloud-agent-actions';
import { isCloudManagedDelegationEnabledFor } from '@/lib/feature-flags/cloud-managed-delegation';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import type { WebAgentActionHost } from './host-context';

const logger = loggerFor('agent-actions/session-context');

export type AgentActionSessionContextResult =
  | { readonly ok: true; readonly host: WebAgentActionHost }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 404 | 429;
      readonly error: string;
    };

function refused(
  status: 401 | 403 | 404 | 429,
  error: string,
): AgentActionSessionContextResult {
  return { ok: false, status, error };
}

const NOT_AUTHORIZED = 'API key is not authorized for this resource';

/** The Core session a scoped, non-guest cowork credential names. */
function credentialSession(user: CurrentCanopyApiUser): string | null {
  const coreSessionId = user.sessionToken?.coreSessionId ?? null;
  return user.apiKeySource === 'COWORK_SESSION' && !isGuestPrincipal(user)
    ? coreSessionId
    : null;
}

interface CallingChat {
  readonly row: {
    readonly externalId: string;
    readonly taskChatExternalId: string | null;
    readonly agentSpawnDepth: number;
    readonly spawnedByChatExternalId: string | null;
    readonly delegationClaimedAt: Date | null;
    readonly delegationId: string | null;
    readonly delegationParentCoreSessionId: string | null;
    readonly workspace: { readonly name: string };
  };
  readonly chat: OwnedChat;
}

/**
 * The settled, untrashed chat the session belongs to, owned by the user. A
 * delegated child resolves to its own row by its own session (CAN-6298); the
 * row is READY only after Core created the child, and Core runs it only after
 * that.
 */
async function callingChat(
  user: CurrentCanopyApiUser,
  coreSessionId: string,
): Promise<CallingChat | null> {
  const row = await prisma.cloudChat.findFirst({
    where: {
      coreAgentSessionId: coreSessionId,
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      workspace: { account: { userId: user.id } },
    },
    select: {
      externalId: true,
      taskChatExternalId: true,
      agentSpawnDepth: true,
      spawnedByChatExternalId: true,
      delegationClaimedAt: true,
      delegationId: true,
      delegationParentCoreSessionId: true,
      workspace: { select: { name: true } },
    },
  });
  if (row === null) return null;
  const chat = await getOwnedChat(user.id, row.externalId);
  return chat === null || chat.ownerIsGuest ? null : { row, chat };
}

/**
 * What a delegated child was granted, read from its Core delegation under
 * the parent session it was created under: Core shows a delegation only to
 * its ancestors. Anything that doesn't prove the grant, including a record
 * that names another session, gives the narrowest grant, so a failed read
 * never widens the child's surface.
 */
async function delegatedChildGrant(
  chat: OwnedChat,
  delegationId: string,
  parentCoreSessionId: string | null,
): Promise<DelegatedChildGrant> {
  if (parentCoreSessionId === null) return NARROWEST_DELEGATED_CHILD_GRANT;
  try {
    const snapshot = await getCoreFacade().getAgentDelegation(
      chat.accountId,
      parentCoreSessionId,
      delegationId,
    );
    if (snapshot.agentSessionId !== chat.coreAgentSessionId) {
      logger.warn('delegated child grant names another session', {
        chatId: chat.chatId,
        delegationId,
      });
      return NARROWEST_DELEGATED_CHILD_GRANT;
    }
    return {
      writeGrant: snapshot.writeGrant,
      nestedAllowed: snapshot.nestedAllowed,
    };
  } catch (error) {
    logger.warn('delegated child grant unavailable', {
      chatId: chat.chatId,
      delegationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NARROWEST_DELEGATED_CHILD_GRANT;
  }
}

/** Whether the owner may still act as the workspace's organization. */
async function isWorkOwner(
  user: CurrentCanopyApiUser,
  chat: OwnedChat,
): Promise<boolean> {
  try {
    await assertCloudWorkOwner(user, chat.workspaceOwnerOrganization ?? null);
    return true;
  } catch (error) {
    if (error instanceof WorkOwnerRefusedError) return false;
    throw error;
  }
}

/**
 * The trusted caller of an agent-actions request. Only a cowork session
 * credential minted with the `agent-actions` scope is accepted; it names the
 * Core session, which must be the live session of a settled, untrashed
 * cloud chat its user owns. Guests are refused, the rollout flag is read for
 * the owner on every request, and the owner must still be a member of the
 * workspace's owning organization.
 */
export async function resolveAgentActionSessionContext(
  request: Request,
): Promise<AgentActionSessionContextResult> {
  const auth = await getCurrentCanopyApiUser(request, {
    requiredScope: 'agent-actions',
    requireExplicitScope: true,
  });
  if (!auth.ok) return refused(auth.status, auth.error);
  const { user } = auth;
  const coreSessionId = credentialSession(user);
  if (coreSessionId === null) return refused(403, NOT_AUTHORIZED);
  if (!(await isCloudAgentActionsEnabledForApiUser(user))) {
    return refused(404, 'not_found');
  }
  const calling = await callingChat(user, coreSessionId);
  if (calling === null) return refused(404, 'not_found');
  const { row, chat } = calling;
  if (!(await isWorkOwner(user, chat))) {
    return refused(403, 'work_owner_not_member');
  }
  const brand =
    chat.catalogBrand === undefined || chat.catalogBrand === null
      ? null
      : resolveBrandById(chat.catalogBrand);
  if (brand === null) return refused(404, 'not_found');
  // A child row is marked by its claim. One that can't name its delegation
  // and parent is refused rather than served the full surface.
  let delegation: WebAgentActionHost['delegation'];
  if (row.delegationClaimedAt !== null) {
    if (row.delegationId === null || row.spawnedByChatExternalId === null) {
      return refused(404, 'not_found');
    }
    delegation = {
      delegationId: row.delegationId,
      parentChatId: row.spawnedByChatExternalId,
      grant: await delegatedChildGrant(
        chat,
        row.delegationId,
        row.delegationParentCoreSessionId,
      ),
    };
  }
  return {
    ok: true,
    host: {
      user,
      chat,
      scope: {
        workspaceId: chat.workspaceId,
        worktreeId: row.taskChatExternalId ?? chat.chatId,
        chatId: chat.chatId,
      },
      workspaceName: row.workspace.name,
      agentSpawnDepth: row.agentSpawnDepth,
      ...(delegation === undefined ? {} : { delegation }),
      managedDelegation:
        chat.protocolVersion === 2 &&
        (await isCloudManagedDelegationEnabledFor(user)),
      brandId: brand.id,
      brand: {
        displayName: brand.displayName,
        toolNamespace: brand.tools.namespace,
      },
    },
  };
}

/**
 * Identifies the calling chat's running turn, which the per-turn limit, the
 * idempotency keys, and the ids derived from them count by. Null when Core
 * cannot name it: the lookup failed, or the session reports no running
 * turn. There is no fallback key, because a later lookup of the same turn
 * would name it differently and split its keys and quota bucket.
 */
export async function resolveAgentActionTurnKey(
  host: WebAgentActionHost,
): Promise<string | null> {
  const sessionId = host.chat.coreAgentSessionId;
  try {
    const session = await getCoreFacade().getAgentSession(
      host.chat.accountId,
      sessionId,
    );
    if (session.activeTurnId !== undefined) {
      return `${sessionId}:${session.activeTurnId}`;
    }
  } catch (error) {
    logger.warn('agent action turn unavailable', {
      chatId: host.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return null;
}

/**
 * Who sent the calling chat's running turn, which decides whether agent
 * actions may run in it at all (v1: only in the owner's own turns, and in a
 * delegated child's turns on its restricted surface).
 *
 * - `delegate`: the calling chat is a managed delegation child. Its turns
 *   come from its parent's agent through Core, never from the owner, so it
 *   is never treated as owner-prompted; it gets only the surface its grant
 *   allows. Child rows are never shared on their own.
 * - A chat that is not shared can only be prompted by its owner.
 * - In a shared chat, the running turn is found in Core's conversation and
 *   its request id looked up in the turn attributions, which record the
 *   sender of every turn accepted into a shared chat, owner or recipient.
 *   Only an attribution to the owner admits the turn.
 * - `unknown`: a shared chat whose running turn cannot be named (a v1
 *   session, or not exactly one running turn); actions are refused.
 * - `unavailable`: Core could not be read, or the running turn's sender is
 *   not recorded yet (it is written once Core accepts the turn); the caller
 *   may retry. A sender that is never recorded keeps the turn refused.
 */
export async function resolveAgentActionPrompter(
  host: WebAgentActionHost,
): Promise<'owner' | 'delegate' | 'recipient' | 'unknown' | 'unavailable'> {
  if (host.delegation !== undefined) return 'delegate';
  const container = await findCloudChatContainer(host.chat.chatId);
  if (container === null) return 'owner';
  if (host.chat.protocolVersion !== 2) return 'unknown';
  let clientRequestId: string;
  try {
    const conversation = await getCoreFacade().getAgentConversation(
      host.chat.accountId,
      host.chat.coreAgentSessionId,
    );
    if ('@type' in conversation) return 'unknown';
    const running = conversation.turns.filter(
      (turn) => turn.status === 'RUNNING',
    );
    const [turn] = running;
    if (running.length !== 1 || turn === undefined) return 'unknown';
    clientRequestId = turn.clientRequestId;
  } catch (error) {
    logger.warn('agent action prompter unavailable', {
      chatId: host.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'unavailable';
  }
  const author = await findCloudChatTurnAttributionActor(
    container.id,
    container.organizationId,
    isUuid(clientRequestId)
      ? canonicalizeUuid(clientRequestId)
      : clientRequestId,
  );
  if (author === null) return 'unavailable';
  return author === host.user.id ? 'owner' : 'recipient';
}
