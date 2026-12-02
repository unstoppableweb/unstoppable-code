import {
  AgentPortError,
  type AgentChatState,
  type AgentModelList,
} from '@canopy/agent-actions';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { CloudCapabilityReconcileError } from '@/lib/capabilities/capability-reconcile-error';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import {
  CloudChatActorInputError,
  type CloudChatActor,
} from '@/lib/cloud/cloud-chat-actor';
import type { CloudChatTurnSender } from '@/lib/cloud/cloud-agent-sender';
import { createCloudChatForActor } from '@/lib/cloud/cloud-chat-create-for-actor';
import { sendCloudChatMessageForActor } from '@/lib/cloud/cloud-chat-send-for-actor';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import {
  CloudAccountProvisioningError,
  CloudConversationV2UnavailableError,
  CloudCapabilityDeliveryBusyError,
  CloudGuestModelSelectionError,
  CloudInvalidModelError,
  CloudProvisioningError,
  CloudProvisioningLimitError,
  CloudTerminalSourceConflictError,
  CloudWorkspaceProvisioningError,
  deriveChatTitle,
  forkCloudChat,
  getOwnedChat,
  listChatMessages,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { GuestModelUnavailableError } from '@/lib/cloud/guest-model-error';
import { definitivelyRejectedProvisioning } from '@/lib/cloud/provisioning-outcome';
import { OLDER_FORMAT_CHAT_NOTICE_COPY } from '@canopy/ui-shared/lib/older-format-chat-copy';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { loggerFor } from '@/lib/logger';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';
import { ModelRoutingInProgressError } from '@/lib/model-routing/model-routing-service';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  archiveChatTab,
  archiveChatTabIn,
  ChatQueueKeptMovingError,
  stopChatTurnsForAgent,
} from '@/lib/web-core/chat-control';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import { isCoreTurnRunning, isLiveCoreSession } from './cloud-watchers/service';
import {
  Prisma,
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../generated/client';
import {
  ChatArchiveClaimError,
  withChatArchiveClaim,
} from '@/lib/cloud/cloud-chat-send-fence';
import { projectCloudModelList } from './cloud-model-options';
import { agentActionUuid, type WebAgentActionHost } from './host-context';
import type {
  WebAgentBackend,
  WebAgentChat,
  WebAgentTask,
} from './web-environment-port';

const logger = loggerFor('agent-actions/cloud-backend');

/** Bounds every listing; a workspace past it lists its oldest items. */
const MAX_LISTED = 500;
const LAST_RESPONSE_WINDOW = 20;

/**
 * The calling chat as the sender of a turn it sends, from the trusted host:
 * its project, task and chat ids and the labels they have now. A retry of an
 * accepted turn re-posts the labels Core accepted (`replayedCoreSender`), so
 * a chat renamed in between still replays it.
 */
function callingChatSender(host: WebAgentActionHost): CloudChatTurnSender {
  return {
    kind: 'cloud_chat',
    projectId: host.scope.workspaceId,
    taskId: host.scope.worktreeId,
    chatId: host.scope.chatId,
    chatTitle: host.chat.title?.trim() || 'New chat',
    projectLabel: host.workspaceName,
  };
}

function actorOf(host: WebAgentActionHost): CloudChatActor {
  return {
    kind: 'api',
    user: host.user,
    catalogBrand: host.brandId,
    client: {
      surface: ProductActivitySurface.OTHER,
      surfaceSource: ProductActivitySurfaceSource.INFERRED,
      clientVersion: null,
    },
  };
}

/** Socket failures after which a request may or may not have reached Core. */
const UNAVAILABLE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
]);
const TIMEOUT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function transportCode(error: unknown): string | null {
  if (!(error instanceof TypeError)) return null;
  const cause: unknown = error.cause;
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) {
    return null;
  }
  return typeof cause.code === 'string' ? cause.code : null;
}

/**
 * A failure that says nothing about whether the write happened: Core or the
 * service in front of it timed out or was briefly unavailable, or the cloud
 * service asked to be tried again shortly. The family treats these as an
 * unknown outcome (`isUnknownWriteOutcome`), so a retry of the same call
 * converges on what the first attempt may have done.
 */
function transientPortError(error: unknown): AgentPortError | null {
  if (error instanceof CoreApiError) {
    if (error.status === 504 || error.status === 408) {
      return new AgentPortError(
        'timeout',
        'The cloud service timed out; the request may have gone through. Retry the same call.',
        true,
      );
    }
    if (error.status === 502 || error.status === 503) {
      return new AgentPortError(
        'surface_unavailable',
        'The cloud service is briefly unavailable. Retry the same call.',
        true,
      );
    }
    return null;
  }
  const code = transportCode(error);
  if (code !== null && TIMEOUT_TRANSPORT_CODES.has(code)) {
    return new AgentPortError(
      'timeout',
      'The cloud service did not answer in time; the request may have gone through. Retry the same call.',
      true,
    );
  }
  if (code !== null && UNAVAILABLE_TRANSPORT_CODES.has(code)) {
    return new AgentPortError(
      'surface_unavailable',
      'The cloud service could not be reached. Retry the same call.',
      true,
    );
  }
  if (
    error instanceof CloudAccountProvisioningError ||
    error instanceof CloudWorkspaceProvisioningError ||
    error instanceof CloudCapabilityDeliveryBusyError ||
    error instanceof GuestModelUnavailableError ||
    error instanceof CloudConversationV2UnavailableError ||
    error instanceof ModelRoutingInProgressError ||
    (error instanceof CloudCapabilityReconcileError && error.reason === 'retry')
  ) {
    return new AgentPortError('surface_unavailable', error.message, true);
  }
  return null;
}

/** The cloud service refusals an agent can act on, as port errors. */
export function toAgentPortError(error: unknown): unknown {
  const transient = transientPortError(error);
  if (transient !== null) return transient;
  if (error instanceof CloudChatActorInputError) {
    return new AgentPortError(
      error.status === 404 ? 'not_found' : 'invalid_payload',
      error.message,
    );
  }
  if (error instanceof CloudNotFoundError) {
    return new AgentPortError('not_found', 'The chat was not found.');
  }
  if (
    error instanceof CloudInvalidModelError ||
    error instanceof CloudGuestModelSelectionError
  ) {
    return new AgentPortError('not_found', 'The model is not available.');
  }
  if (error instanceof CloudBillingError) {
    return new AgentPortError('quota_exceeded', error.message);
  }
  if (error instanceof CloudProvisioningLimitError) {
    return new AgentPortError(
      'quota_exceeded',
      'Too many new tasks were started recently. Try again later.',
      true,
    );
  }
  if (
    error instanceof CloudLifecycleConflictError ||
    error instanceof CloudTerminalSourceConflictError
  ) {
    return new AgentPortError('invalid_target', error.message);
  }
  return error;
}

async function translated<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toAgentPortError(error);
  }
}

/**
 * A chat create or fork, translated like any write, except that a failure
 * after Core may have minted the session is an unknown outcome. Once the
 * service reports the chat exists (`onEffect`), the port treats any failure
 * that way; before that, Core may still have minted it when the saga
 * leaves the row pointing at the session for the reconciler to adopt
 * (`CloudProvisioningError`), or Core failed a create it was sent without
 * definitively refusing it. Such a write may have happened, so it keeps its
 * reservation, and a retry of the same call resumes the same row: its id
 * (or fork claim id) is the saga's claim and Core's idempotency key.
 */
async function translatedProvisioning<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const translatedError = toAgentPortError(error);
    if (translatedError instanceof AgentPortError) throw translatedError;
    if (
      error instanceof CloudProvisioningError ||
      (error instanceof CoreApiError &&
        !definitivelyRejectedProvisioning(error))
    ) {
      throw new AgentPortError(
        'surface_unavailable',
        'The chat may have been started but could not be finished. Retry the same call to reach it.',
        true,
      );
    }
    throw translatedError;
  }
}

interface ChatRow {
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly title: string | null;
  readonly modelDefinitionId: string | null;
  readonly coreAgentSessionId: string;
  readonly archivedAt: Date | null;
  readonly createdAt: Date;
  readonly workspace: {
    readonly externalId: string;
    readonly account: { readonly coreContextAccountId: string };
  };
}

const CHAT_SELECT = {
  externalId: true,
  taskChatExternalId: true,
  title: true,
  modelDefinitionId: true,
  coreAgentSessionId: true,
  archivedAt: true,
  createdAt: true,
  workspace: {
    select: {
      externalId: true,
      account: { select: { coreContextAccountId: true } },
    },
  },
} satisfies Prisma.CloudChatSelect;

/**
 * Chats the owner may see: settled, not deleted, in a live workspace; with a
 * workspace id, only that workspace's.
 */
function visibleChatWhere(
  userId: number,
  workspaceExternalId?: string,
): Prisma.CloudChatWhereInput {
  return {
    provisioningState: 'READY',
    delegationClaimedAt: null,
    purgedAt: null,
    workspace: {
      archivedAt: null,
      purgedAt: null,
      account: { userId },
      ...(workspaceExternalId === undefined
        ? {}
        : { externalId: workspaceExternalId }),
    },
  };
}

async function chatState(row: ChatRow): Promise<AgentChatState> {
  if (row.archivedAt !== null) return 'archived';
  try {
    const session = await getCoreFacade().getAgentSession(
      row.workspace.account.coreContextAccountId,
      row.coreAgentSessionId,
    );
    return isCoreTurnRunning(session) ? 'running' : 'idle';
  } catch (error) {
    logger.warn('agent action chat status unavailable', {
      chatId: row.externalId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'idle';
  }
}

async function toAgentChat(row: ChatRow): Promise<WebAgentChat> {
  return {
    chatId: row.externalId,
    workspaceId: row.workspace.externalId,
    taskId: row.taskChatExternalId ?? row.externalId,
    title: row.title,
    state: await chatState(row),
    modelId: row.modelDefinitionId,
    createdAt: row.createdAt,
  };
}

async function listModels(host: WebAgentActionHost): Promise<AgentModelList> {
  const workOwner = verifiedWorkOwnerForWorkspace(
    host.chat.workspaceOwnerOrganization,
  );
  const owner = await resolvePolicyOwner(host.user, workOwner);
  const catalog = await loadCloudModelCatalogForUser(host.user.id, {
    guestDisplayDefault: host.user.isAnonymous,
    owner,
    workOwner,
  });
  return projectCloudModelList(catalog);
}

/**
 * The newest assistant reply of a backward (newest-first) page. When every
 * message carries a sequence the highest one wins, whatever the page order.
 */
function newestAssistantText(
  newestFirst: readonly { role: string; text: string; sequence?: number }[],
): string | undefined {
  const replies = newestFirst.filter((message) => message.role === 'ASSISTANT');
  if (replies.every((message) => message.sequence !== undefined)) {
    return [...replies].sort(
      (left, right) => (right.sequence ?? 0) - (left.sequence ?? 0),
    )[0]?.text;
  }
  return replies[0]?.text;
}

const TASK_SELECT = {
  externalId: true,
  title: true,
  archivedAt: true,
  createdAt: true,
} as const;

function toAgentTask(row: {
  externalId: string;
  title: string | null;
  archivedAt: Date | null;
  createdAt: Date;
}): WebAgentTask {
  return {
    taskId: row.externalId,
    title: row.title,
    createdAt: row.createdAt,
    archived: row.archivedAt !== null,
  };
}

/** Rows after a keyset position in the (created_at, id) order. */
function afterCursor(after: {
  createdAt: Date;
  id: number;
}): Prisma.CloudChatWhereInput {
  return {
    OR: [
      { createdAt: { gt: after.createdAt } },
      { createdAt: after.createdAt, id: { gt: after.id } },
    ],
  };
}

/** The opaque position after a row: its creation time and row id. */
function encodeTaskCursor(row: { createdAt: Date; id: number }): string {
  return Buffer.from(
    `${String(row.createdAt.getTime())}:${String(row.id)}`,
  ).toString('base64url');
}

function decodeTaskCursor(cursor: string): { createdAt: Date; id: number } {
  const match = /^(\d+):(\d+)$/.exec(
    Buffer.from(cursor, 'base64url').toString(),
  );
  const time = Number(match?.[1]);
  const id = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(time) || !Number.isSafeInteger(id)) {
    throw new AgentPortError('invalid_payload', 'The cursor is not valid.');
  }
  return { createdAt: new Date(time), id };
}

/** The instant title a prompted chat gets, for a chat created without one. */
function titleOf(prompt: string): { title?: string } {
  const title = deriveChatTitle(prompt);
  return title === null ? {} : { title };
}

/**
 * A chat its owner can see in one workspace, with its task, from metadata
 * only (no Core call), or null.
 */
export async function findOwnedChatTask(
  userId: number,
  workspaceExternalId: string,
  chatId: string,
): Promise<{ chatId: string; taskId: string } | null> {
  if (!isUuid(chatId)) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      ...visibleChatWhere(userId, workspaceExternalId),
      externalId: chatId.toLowerCase(),
    },
    select: { externalId: true, taskChatExternalId: true },
  });
  return row === null
    ? null
    : {
        chatId: row.externalId,
        taskId: row.taskChatExternalId ?? row.externalId,
      };
}

/**
 * A task's chats its owner can see in one workspace, oldest first, archived
 * ones included; `cursor` is the previous page's `nextCursor`.
 */
export async function listTaskChats(
  userId: number,
  workspaceExternalId: string,
  taskId: string,
  page: { pageSize: number; cursor?: string },
): Promise<{ items: readonly WebAgentChat[]; nextCursor: string | null }> {
  if (!isUuid(taskId)) return { items: [], nextCursor: null };
  const after =
    page.cursor === undefined ? null : decodeTaskCursor(page.cursor);
  const size = Math.min(page.pageSize, MAX_LISTED);
  const rows = await prisma.cloudChat.findMany({
    where: {
      ...visibleChatWhere(userId, workspaceExternalId),
      AND: [
        {
          OR: [
            { externalId: taskId, taskChatExternalId: null },
            { taskChatExternalId: taskId },
          ],
        },
        ...(after === null ? [] : [afterCursor(after)]),
      ],
    },
    select: { ...CHAT_SELECT, id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: size + 1,
  });
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return {
    items: await Promise.all(items.map(toAgentChat)),
    nextCursor:
      rows.length > size && last !== undefined ? encodeTaskCursor(last) : null,
  };
}

/**
 * The observed state of each of the owner's live chats named, by chat id:
 * `running` while its Core session is live, else `idle` or `archived`.
 * Chats the owner cannot see are left out.
 */
export async function observeCloudChatStates(
  userId: number,
  chatIds: readonly string[],
): Promise<ReadonlyMap<string, AgentChatState>> {
  const ids = chatIds.filter(isUuid).map((id) => id.toLowerCase());
  if (ids.length === 0) return new Map();
  const rows = await prisma.cloudChat.findMany({
    where: { ...visibleChatWhere(userId), externalId: { in: ids } },
    select: CHAT_SELECT,
  });
  return new Map(
    await Promise.all(
      rows.map(
        async (row): Promise<[string, AgentChatState]> => [
          row.externalId,
          await chatState(row),
        ],
      ),
    ),
  );
}

/** The cloud backend of the agent surface, as the calling chat's owner. */
export const cloudAgentBackend: WebAgentBackend = {
  workspace: (host) =>
    Promise.resolve({
      name: host.workspaceName,
      kind: 'cowork',
      repositories: [],
    }),
  listTasks: async (host, page) => {
    const after =
      page.cursor === undefined ? null : decodeTaskCursor(page.cursor);
    const rows = await prisma.cloudChat.findMany({
      where: {
        ...visibleChatWhere(host.user.id, host.scope.workspaceId),
        taskChatExternalId: null,
        archivedAt: null,
        ...(after === null ? {} : afterCursor(after)),
      },
      select: { ...TASK_SELECT, id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: Math.min(page.pageSize, MAX_LISTED) + 1,
    });
    const size = Math.min(page.pageSize, MAX_LISTED);
    const items = rows.slice(0, size);
    const last = items.at(-1);
    return {
      items: items.map(toAgentTask),
      nextCursor:
        rows.length > size && last !== undefined
          ? encodeTaskCursor(last)
          : null,
    };
  },
  getTask: async (host, taskId) => {
    if (!isUuid(taskId)) return null;
    const row = await prisma.cloudChat.findFirst({
      where: {
        ...visibleChatWhere(host.user.id, host.scope.workspaceId),
        externalId: taskId.toLowerCase(),
        taskChatExternalId: null,
      },
      select: TASK_SELECT,
    });
    return row === null ? null : toAgentTask(row);
  },
  listChats: (host, taskId, page) =>
    listTaskChats(host.user.id, host.scope.workspaceId, taskId, page),
  findChat: async (host, chatId) => {
    if (!isUuid(chatId)) return null;
    const row = await prisma.cloudChat.findFirst({
      where: {
        ...visibleChatWhere(host.user.id),
        externalId: chatId.toLowerCase(),
      },
      select: CHAT_SELECT,
    });
    return row === null ? null : toAgentChat(row);
  },
  lastResponse: async (host, chatId) => {
    const chat = await getOwnedChat(host.user.id, chatId);
    if (!chat) return null;
    const messages = await listChatMessages(chat, {
      limit: LAST_RESPONSE_WINDOW,
      direction: 'backward',
    });
    const text = newestAssistantText(messages) ?? '';
    return text.trim().length === 0 ? null : text;
  },
  createChat: (host, input, tookEffect) =>
    translatedProvisioning(async () => {
      const thinkingLevel = input.model?.thinkingLevel;
      if (thinkingLevel !== undefined && !isCoreThinkingLevel(thinkingLevel)) {
        // models.list never advertises it; refuse rather than drop it.
        throw new AgentPortError(
          'validation_failed',
          `Thinking level ${thinkingLevel} is not available for cloud chats.`,
        );
      }
      const result = await createCloudChatForActor(
        actorOf(host),
        {
          workspaceId: input.workspaceId ?? host.scope.workspaceId,
          externalId: input.externalId,
          // No prompt: the port submits it once the chat is set up.
          ...(input.title === undefined
            ? titleOf(input.openingPrompt)
            : { title: input.title }),
          ...(input.model === undefined
            ? {}
            : { modelDefinitionId: input.model.id }),
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          ...(input.taskChatExternalId === null
            ? {}
            : { taskChatExternalId: input.taskChatExternalId }),
          agentLineage: {
            spawnedByChatExternalId: input.lineage.parentChatId,
            depth: input.lineage.depth,
          },
        },
        { after: host.after, onEffect: tookEffect },
      );
      if (result.kind !== 'created') {
        throw new AgentPortError(
          'authentication_failed',
          'The chat owner could not be authorized to start a chat.',
        );
      }
      return {
        chatId: result.chat.externalId,
        taskId: result.chat.taskChatExternalId ?? result.chat.externalId,
        modelId: result.chat.modelDefinitionId,
      };
    }),
  postMessage: (host, input, tookEffect) =>
    translated(async () => {
      const chat = await getOwnedChat(host.user.id, input.chatId);
      if (!chat) throw new CloudNotFoundError('chat not found');
      const actor = actorOf(host);
      if (chat.protocolVersion === 2) {
        const accepted = await sendCloudConversationTurnForActor(
          actor,
          {
            access: {
              chat,
              actor: {
                userId: host.user.id,
                isOwner: true,
                capabilities: ['VIEW', 'PROMPT'],
              },
            },
            clientRequestId: input.clientRequestId,
            content: input.text,
            ...(input.hiddenContext === undefined
              ? {}
              : { hiddenContext: input.hiddenContext }),
            ...(input.fromCallingChat === true
              ? { agentSender: callingChatSender(host) }
              : {}),
            // A retry after an unknown outcome recovers the accepted turn.
            ...(input.retryUncertain === true ? { retryUncertain: true } : {}),
          },
          { after: host.after, onEffect: tookEffect },
        );
        return {
          delivery: accepted.turn.status === 'QUEUED' ? 'queued' : 'submitted',
          messageId: accepted.message.id,
          turnId: accepted.turn.turnId,
        };
      }
      const sent = await sendCloudChatMessageForActor(
        actor,
        {
          chat,
          text: input.text,
          ...(input.hiddenContext === undefined
            ? {}
            : { hiddenContext: input.hiddenContext }),
          ...(input.fromCallingChat === true
            ? { agentSender: callingChatSender(host) }
            : {}),
          clientRequestId: input.clientRequestId,
          ...(input.retryUncertain === true ? { replayHint: true } : {}),
        },
        { after: host.after, onEffect: tookEffect },
      );
      return { delivery: 'submitted', messageId: sent.message.id };
    }),
  listModels: (host) => translated(() => listModels(host)),
  forkChat: (host, input, tookEffect) =>
    translatedProvisioning(async () => {
      const fork = await forkCloudChat(
        host.user.id,
        host.chat.chatId,
        host.chat.coreAgentSessionId,
        input.forkClaimId,
        {
          agentLineage: {
            spawnedByChatExternalId: input.lineage.parentChatId,
            depth: input.lineage.depth,
          },
          onEffect: tookEffect,
        },
      ).catch((error: unknown) => {
        // An older-format chat is never forked (CAN-6924): a final refusal,
        // not a write whose outcome is unknown.
        if (
          error instanceof CoreApiError &&
          error.code === 'AGENT_CONVERSATION_PROTOCOL_MISMATCH'
        )
          throw new AgentPortError(
            'invalid_target',
            OLDER_FORMAT_CHAT_NOTICE_COPY.title,
            false,
          );
        throw error;
      });
      return {
        chatId: fork.externalId,
        taskId: fork.taskChatExternalId ?? fork.externalId,
      };
    }),
  stopTurns: (host, input) =>
    translated(async () => {
      const chat = await workspaceChat(host, input.chatId);
      try {
        return await stopChatTurnsForAgent(chat, {
          cancelQueued: input.cancelQueued,
          commandId: (turnId) =>
            agentActionUuid(
              `chat-control:${String(host.user.id)}:${input.idempotencyKey}:${turnId}`,
            ),
        });
      } catch (error) {
        // Some queued turns may be cancelled already: an unknown outcome
        // that a retry of the same call finishes.
        if (error instanceof ChatQueueKeptMovingError)
          throw new AgentPortError(
            'surface_unavailable',
            `${error.message} Nothing was interrupted. Retry the same call.`,
            true,
          );
        throw error;
      }
    }),
  archiveChat: (host, chatId) =>
    translated(async () => {
      const row = isUuid(chatId)
        ? await prisma.cloudChat.findFirst({
            where: {
              ...visibleChatWhere(host.user.id, host.scope.workspaceId),
              externalId: chatId.toLowerCase(),
            },
            select: CHAT_SELECT,
          })
        : null;
      if (row === null) throw notFoundChat(chatId);
      if (row.archivedAt !== null)
        return { archived: await archiveChatTab(host.user.id, row) };
      const archivedWith = await chatsArchivedWith(host, row);
      try {
        // Claimed, so no send dispatches to them between Core's answer and
        // the archive (CAN-6332).
        return await withChatArchiveClaim(
          [row, ...archivedWith].map((each) => each.externalId),
          async (confirm) => {
            await assertNothingRunsIn(row, archivedWith);
            return prisma.$transaction(async (tx) => {
              const archived = await archiveChatTabIn(tx, host.user.id, row);
              await confirm(tx);
              return { archived };
            });
          },
        );
      } catch (error) {
        if (error instanceof ChatArchiveClaimError)
          throw error.sendingChatId === null
            ? new AgentPortError(
                'surface_unavailable',
                `Chat ${chatId} could not be held for the archive, so nothing was archived. Retry the same call.`,
                true,
              )
            : runningError(row, error.sendingChatId);
        // A worktree's live task is archived with its worktree, which saves
        // its changes first; that stays the user's call.
        if (error instanceof CloudWorktreeError)
          throw new AgentPortError(
            'invalid_target',
            `Chat ${chatId} is the first chat of a worktree. Archiving it would archive the worktree, which only the user can do.`,
            error.retryable,
          );
        throw error;
      }
    }),
};

/** A task root's live tabs, which archiving the root archives too. */
function chatsArchivedWith(
  host: WebAgentActionHost,
  row: ChatRow,
): Promise<ChatRow[]> {
  return row.taskChatExternalId === null
    ? prisma.cloudChat.findMany({
        where: {
          ...visibleChatWhere(host.user.id, host.scope.workspaceId),
          taskChatExternalId: row.externalId,
          archivedAt: null,
        },
        select: CHAT_SELECT,
      })
    : Promise.resolve([]);
}

/**
 * Refuses an archive that would hide work still running: the chat itself,
 * or, for a task's root, any live tab the archive takes with it. Core's own
 * session status decides; a status it cannot report refuses too, since an
 * archived chat's work would go on out of sight.
 */
async function assertNothingRunsIn(
  row: ChatRow,
  archivedWith: readonly ChatRow[],
): Promise<void> {
  for (const candidate of [row, ...archivedWith]) {
    if (await runsWork(candidate))
      throw runningError(row, candidate.externalId);
  }
}

function runningError(row: ChatRow, runningChatId: string): AgentPortError {
  return new AgentPortError(
    'invalid_target',
    runningChatId === row.externalId
      ? `Chat ${row.externalId} is still running. Stop it with chat.cancel first, then archive it.`
      : `Chat ${row.externalId} is the first chat of a task whose chat ${runningChatId} is still running, and archiving it would archive that chat too. Stop that chat with chat.cancel first.`,
  );
}

/** Whether Core reports the chat's session live; throws when it cannot say. */
async function runsWork(row: ChatRow): Promise<boolean> {
  try {
    return isLiveCoreSession(
      await getCoreFacade().getAgentSession(
        row.workspace.account.coreContextAccountId,
        row.coreAgentSessionId,
      ),
    );
  } catch (error) {
    logger.warn('agent action archive status unavailable', {
      chatId: row.externalId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new AgentPortError(
      'execution_failed',
      `Whether chat ${row.externalId} is running could not be read, so nothing was archived. Retry the same call.`,
      true,
    );
  }
}

function notFoundChat(chatId: string): AgentPortError {
  return new AgentPortError('not_found', `Chat ${chatId} was not found.`);
}

/** The owner's chat in the calling chat's workspace, for a control write. */
async function workspaceChat(
  host: WebAgentActionHost,
  chatId: string,
): Promise<OwnedChat> {
  const chat = isUuid(chatId)
    ? await getOwnedChat(host.user.id, chatId.toLowerCase())
    : null;
  if (chat === null || chat.workspaceId !== host.scope.workspaceId)
    throw notFoundChat(chatId);
  return chat;
}
