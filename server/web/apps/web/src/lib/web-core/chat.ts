// ---------------------------------------------------------------------------
// Cloud chats over the web core (CAN-4156).
//
// Each operation delegates to the cloud chat service the `/api/cloud/chats`
// routes call, with the same VIEW/PROMPT checks, so Core stays the one owner
// of the queue, the transcript and turn dedup. Protocol ids are the cloud
// external ids: `workspaceId` (a lifecycle command's `projectId`) is the
// project, `worktreeId` the task (its root chat), `chatId` the chat.
// ---------------------------------------------------------------------------

import 'server-only';
import { after } from 'next/server';
import { QUEUED_EDIT_HOLD_REJECTIONS } from '@/lib/cloud/queued-edit-hold-rejections';
import { AgentPortError } from '@canopy/agent-actions';
import {
  CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
  CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  CORE_QUERY_DEFINITIONS,
  CoreChatSnapshotGetResultSchema,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type CanopyWorkspaceScope,
  CoreChatCommandReceiptSchema,
  type CoreChatTabSettings,
} from '@canopy/protocol/canopy-core';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import { z } from 'zod';
import { listTaskChats } from '@/lib/agent-actions/cloud-agent-backend';
import { isLiveCoreSession } from '@/lib/agent-actions/cloud-watchers/service';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { QUEUE_RETRY_EXPIRED_REASON } from '@/lib/cloud/queue-retry-expired';
import { QUEUE_EDIT_HOLD_ENDED_REASON } from '@/lib/cloud/queue-edit-hold-ended';
import {
  maybeParseConversationCoreError,
  type ConversationAcceptedTurn,
  type ConversationSnapshot,
  type QueuedTurnEditHoldInput,
} from '@/lib/cloud/conversation-v2-wire';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import {
  CloudChatActorInputError,
  type CloudChatActor,
} from '@/lib/cloud/cloud-chat-actor';
import { CloudChatAttachmentError } from '@/lib/cloud/cloud-chat-attachments';
import {
  ChatCommandSupersedeLapsedError,
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
  isCoreCommandFencedError,
  prismaChatCommandFenceStore,
  supersedeChatCommand,
} from '@/lib/cloud/cloud-chat-command-fence';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';
import { cloudChatCreateErrorResponse } from '@/lib/cloud/cloud-chat-create-error-response';
import { createCloudChatForActor } from '@/lib/cloud/cloud-chat-create-for-actor';
import {
  MAX_CLOUD_CHAT_TITLE_LENGTH,
  parseCloudChatCreateRequest,
} from '@/lib/cloud/cloud-chat-create-request';
import { sendCloudChatMessageForActor } from '@/lib/cloud/cloud-chat-send-for-actor';
import type { CloudTurnSender } from '@/lib/cloud/cloud-agent-sender';
import { queuedTurnDisplay } from '@/lib/cloud/queued-turn-display';
import { loadConversationSnapshotBody } from '@/lib/cloud/cloud-conversation-snapshot-body';
import {
  acceptedClientRequest,
  commandOwnedConversationTurn,
  holdOwnedConversationTurn,
  loadOwnedConversationSnapshot,
} from '@/lib/cloud/cloud-conversation-service';
import {
  branchForkExternalId,
  chatLineageSessionIds,
  closeChatTabIn,
  CloudChatExternalIdTakenError,
  CloudTerminalSourceConflictError,
  CloudContinuationReceiptConflictError,
  continueCloudChat,
  forkCloudChat,
  cancelChatTurn,
  CloudNotFoundError,
  getOwnedChat,
  answeredModelHarness,
  interruptChatConversationTurn,
  renameChatInFeed,
  setChatModelInFeed,
  setChatModelSelectionMode,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { readCoreMessageModel } from '@/lib/cloud/core-wire';
import {
  CloudLifecycleConflictError,
  CloudWorkspaceDefaultsConflictError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from '@/lib/cloud/cloud-errors';
import { stopDelegatesOfRetiredChat } from '@/lib/cloud/cloud-managed-delegation';
import {
  terminalChatSessionStatus,
  type TerminalChatSessionStatus,
} from '@/lib/cloud/cloud-session-status';
import { head as chatFeedHead } from '@/lib/web-core/chat-feed';
import { chatSnapshotSandbox } from '@/lib/web-core/chat-sandbox-state';
import { record } from '@/lib/web-core/workspaces';
import {
  setChatLifecycle,
  setChatLifecycleIn,
} from '@/lib/cloud/cloud-lifecycle-service';
import { archiveChatTab } from '@/lib/web-core/chat-control';
import {
  hotSwapAnswer,
  hotSwapChatCapabilities,
} from '@/lib/capabilities/capability-hot-swap-service';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import {
  adoptOwnerRequestCatalogBrand,
  resolveOwnChatCapabilityProducerContext,
} from '@/lib/capabilities/cloud-chat-capability-request';
import { isModelRoutingEnabledForBrowserUser } from '@/lib/feature-flags/model-routing';
import { sendCloudConversationTurnForActor } from '@/lib/cloud/cloud-conversation-turn-for-actor';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { cloudForkRouteErrorResponse } from '@/lib/cloud/cloud-fork-route-error';
import { cloudWorktreeErrorResponse } from '@/lib/cloud/cloud-worktree-responses';
import {
  CloudGuestModelSelectionError,
  CloudModelLockedError,
} from '@/lib/cloud/model-library-error';
import {
  chatContinuationRouteError,
  conversationRouteError,
} from '@/lib/cloud/conversation-route-error';
import { prisma } from '@/lib/prisma';
import { resolveCloudRequestClient } from '@/lib/product-activity/client-surface';
import { isUuid } from '@/lib/uuid';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  withIdempotency,
  withTransactionalIdempotency,
} from '@/lib/web-core/idempotency';
import type { Prisma } from '../../../generated/client';
import {
  defineWebCoreOperation,
  refuse,
  unservedScope,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const NEVER = { kind: 'never' } as const;
const MAX_RETRY_DELAY_MS = 86_400_000;

type RuntimeStatus = z.output<
  (typeof CORE_QUERY_DEFINITIONS)['core.chat.snapshot.get']['result']
>['runtimeByChatId'][string]['status'];

const RUNTIME_STATUS: Readonly<
  Record<ConversationSnapshot['sessionStatus'], RuntimeStatus>
> = {
  QUEUED: 'queued',
  STARTING: 'starting',
  CONTINUE_REQUESTED: 'starting',
  OPEN: 'idle',
  RUNNING: 'streaming',
  WAITING_FOR_USER: 'awaiting_input',
  CANCELLING: 'completing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'interrupted',
  STALE: 'interrupted',
};

/** Session statuses Core also holds between turns, so only a turn shows work. */
const BETWEEN_TURN_STATUSES: ReadonlySet<
  ConversationSnapshot['sessionStatus']
> = new Set([
  'QUEUED',
  'STARTING',
  'CONTINUE_REQUESTED',
  'OPEN',
  'RUNNING',
  'WAITING_FOR_USER',
  'CANCELLING',
]);

/**
 * A live session status counts only with a turn behind it: Core parks a
 * session between turns in WAITING_FOR_USER (CAN-6396), holds one created
 * without a first message in QUEUED (CAN-6092), and keeps one RUNNING for
 * minutes after its last turn (CAN-6607). With no turn running, a queued
 * turn reads queued, or starting once Core starts it, and a chat with
 * neither reads idle. A session that ended reads as its end.
 */
function runtimeStatusOf(
  sessionStatus: ConversationSnapshot['sessionStatus'],
  turnRunning: boolean,
  turnQueued: boolean,
): RuntimeStatus {
  if (turnRunning || !BETWEEN_TURN_STATUSES.has(sessionStatus))
    return RUNTIME_STATUS[sessionStatus];
  if (!turnQueued) return 'idle';
  return sessionStatus === 'STARTING' || sessionStatus === 'CONTINUE_REQUESTED'
    ? 'starting'
    : 'queued';
}

/** A v2 chat's runtime, as core.chat.snapshot.get and core.chat.events serve it. */
export function runtimeOf(
  conversation: Pick<
    ConversationSnapshot,
    'sessionStatus' | 'turns' | 'capabilities'
  >,
): {
  status: RuntimeStatus;
  queuedMessageIds: string[];
  activeTurnId?: string;
  queuedEditHold?: boolean;
} {
  const running = conversation.turns.find((turn) => turn.status === 'RUNNING');
  const queuedMessageIds = conversation.turns
    .filter((turn) => turn.status === 'QUEUED')
    .map((turn) => turn.userMessageId);
  const queuedEditHold = conversation.capabilities?.queuedEditHold;
  return {
    status: runtimeStatusOf(
      conversation.sessionStatus,
      running !== undefined,
      queuedMessageIds.length > 0,
    ),
    queuedMessageIds,
    ...(running === undefined ? {} : { activeTurnId: running.turnId }),
    ...(queuedEditHold === undefined ? {} : { queuedEditHold }),
  };
}

const KIND_BY_STATUS = new Map<number, CanopyErrorPayload['kind']>([
  [400, 'invalid_argument'],
  [401, 'unauthenticated'],
  [402, 'resource_exhausted'],
  [403, 'permission_denied'],
  [404, 'not_found'],
  [409, 'failed_precondition'],
  [429, 'resource_exhausted'],
]);

/**
 * Well-formed fields this host does not serve: a host limit, never the
 * client's bug, so it is capability_unavailable rather than invalid_argument.
 */
function unservedFields(
  fields: readonly string[],
  details: Readonly<Record<string, string>> = {},
): WebCoreError {
  return refuse(
    'capability_unavailable',
    'Cloud chats do not serve these fields.',
    {
      details: { unsupported: [...fields], ...details },
      retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
    },
  );
}

/**
 * Where a call's follow-up writes run: after the response, through Next's
 * `after`, for a call made in a request; inline for a cloud run's in-process
 * calls (CAN-6857), which the run supervisor's worker makes outside any
 * request, where `after` throws once the write is already accepted.
 */
function deferral(session: WebCoreSession): {
  readonly after?: typeof after;
} {
  return session.auth.kind === 'cloud-run' ? {} : { after };
}

/**
 * A send's options: its deferral, and for a cloud run's message, settings
 * that apply to its turn only and are never saved as the chat's (CAN-6857).
 */
function sendOptions(
  session: WebCoreSession,
  signal: AbortSignal | undefined,
): {
  readonly after?: typeof after;
  readonly keepChatSettings?: boolean;
  readonly signal?: AbortSignal;
} {
  // A trusted caller's withdrawal reaches the turn's post, so a send
  // withdrawn while it is prepared posts nothing.
  const withdrawal = signal === undefined ? {} : { signal };
  return session.auth.kind === 'cloud-run'
    ? { keepChatSettings: true, ...withdrawal }
    : { ...deferral(session), ...withdrawal };
}

function actorOf(session: WebCoreSession): CloudChatActor {
  return {
    kind: 'session',
    user: session.user,
    request: session.request,
    personAuthenticated:
      session.auth.kind === 'browser' || session.auth.kind === 'desktop-key',
    client: resolveCloudRequestClient(session.request.headers),
  };
}

/** Core's state version as the protocol revision, which is a JSON number. */
export function revisionOf(stateVersion: string): number {
  const revision = Number(stateVersion);
  if (!Number.isSafeInteger(revision))
    throw new WebCoreError({
      kind: 'internal',
      message: 'The chat revision is outside the protocol range.',
      retry: NEVER,
    });
  return revision;
}

/** A refusal the cloud routes answer, as the same refusal on the wire. */
export async function fromResponse(
  response: Response,
  keyed: boolean,
): Promise<WebCoreError> {
  const body: unknown = await response.json().catch(() => null);
  const error: unknown =
    typeof body === 'object' && body !== null
      ? Reflect.get(body, 'error')
      : null;
  const detail: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'message')
      : error;
  const retryAfter = Number(response.headers.get('Retry-After'));
  const transient =
    response.status >= 500 ||
    response.status === 429 ||
    response.headers.has('Retry-After');
  return new WebCoreError({
    kind:
      KIND_BY_STATUS.get(response.status) ??
      (response.status >= 500 ? 'unavailable' : 'failed_precondition'),
    message:
      typeof detail === 'string' && detail.length > 0
        ? detail
        : 'The chat service refused the request.',
    retry: transient
      ? {
          kind: keyed ? 'same_idempotency_key' : 'same_request',
          ...(retryAfter > 0
            ? { delayMs: Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS) }
            : {}),
        }
      : NEVER,
  });
}

/** Rethrows a cloud service failure as the refusal its route would answer. */
export async function translated(
  error: unknown,
  keyed: boolean,
  toResponse: (error: unknown) => Response | null | undefined,
  /** Keep a route refusal's code as `details.cloudCode`. */
  keepCode = false,
): Promise<never> {
  if (error instanceof WebCoreError) throw error;
  if (error instanceof CloudChatActorInputError)
    throw refuse(
      error.status === 404 ? 'not_found' : 'invalid_argument',
      error.message,
    );
  // The cloud route wrapper's answer for a model the caller cannot pick.
  if (
    error instanceof CloudModelLockedError ||
    error instanceof CloudGuestModelSelectionError
  )
    throw refuse(
      error instanceof CloudModelLockedError
        ? 'permission_denied'
        : 'unauthenticated',
      error.message,
      // cloudCode: the route's own code, which the web's error mapping reads
      // to show its add-credits or sign-in prompt (CAN-6092).
      {
        details: {
          code: error.code,
          cloudCode: error.code,
          recovery: error.recovery,
        },
      },
    );
  const response =
    toResponse(error) ??
    // The refusal the cloud route wrapper serves for any chat route.
    (error instanceof CloudWorktreeError
      ? cloudWorktreeErrorResponse(error)
      : null);
  if (response)
    throw keepCode
      ? // Loaded on use: it loads the worktree routes.
        await (
          await import('@/lib/web-core/worktree-recovery')
        ).refusal(response, keyed)
      : await fromResponse(response, keyed);
  // Core failures no route maps, such as a body-less timeout: the same
  // refusal its status would answer, so a write knows whether to retry.
  if (error instanceof CoreApiError)
    throw await fromResponse(
      Response.json({ error: error.message }, { status: error.status }),
      keyed,
    );
  throw error;
}

/** Refuses a scope selector or another core these chat handlers ignore. */
function assertServedScope(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
  served: readonly ('workspaceId' | 'worktreeId' | 'chatId')[],
): void {
  const unserved = unservedScope(session, scope, served);
  if (unserved !== null) throw unserved;
}

const sendRouteError = (error: unknown): Response | undefined =>
  chatContinuationRouteError(error) ?? conversationRouteError(error);

/**
 * The chat's uploaded attachments `attachments` names, as the REST send
 * takes them: from its current session, else from an earlier session of its
 * chain (newest first), whose refs the send service transfers. An id none of
 * them holds (another chat's or user's) is not_found. A shared chat's
 * recipient passes the ids through, for the send service to refuse as it
 * refuses any owner setting.
 */
async function attachmentRefs(
  access: CloudChatAccess,
  attachments: readonly { readonly attachmentId: string }[] | undefined,
): Promise<readonly unknown[] | undefined> {
  if (attachments === undefined || attachments.length === 0) return undefined;
  if (!access.actor.isOwner) return attachments;
  const { chat } = access;
  const inventory = async (sessionId: string) =>
    getCoreFacade()
      .listSessionAttachments(chat.accountId, sessionId)
      .catch((error: unknown) => {
        // A replaced session Core no longer has holds nothing.
        if (
          sessionId !== chat.coreAgentSessionId &&
          error instanceof CoreApiError &&
          error.status === 404
        )
          return [];
        return translated(error, true, () => null);
      });
  const refs = new Map(
    (await inventory(chat.coreAgentSessionId)).map((ref) => [
      ref.attachmentId,
      ref,
    ]),
  );
  if (attachments.some(({ attachmentId }) => !refs.has(attachmentId)))
    for (const sessionId of [...(await chatLineageSessionIds(chat))]
      .filter((id) => id !== chat.coreAgentSessionId)
      .reverse())
      for (const ref of await inventory(sessionId))
        if (!refs.has(ref.attachmentId)) refs.set(ref.attachmentId, ref);
  return attachments.map(({ attachmentId }) => {
    const ref = refs.get(attachmentId);
    if (ref === undefined)
      throw refuse('not_found', 'The attachment was not found.', {
        details: { field: 'attachments' },
      });
    return ref;
  });
}

/**
 * The REST send's attachment refusal, as the same refusal on the wire: a
 * rate limit or an upstream fault in the transfer stays retryable.
 */
async function attachmentRefusal(
  error: CloudChatAttachmentError,
): Promise<WebCoreError> {
  if (error.status === 429 || error.status >= 500)
    return fromResponse(
      Response.json(
        { error: error.message },
        {
          status: error.status,
          ...(error.retryAfterSeconds === undefined
            ? {}
            : { headers: { 'Retry-After': String(error.retryAfterSeconds) } }),
        },
      ),
      true,
    );
  return refuse(
    error.status === 404 ? 'not_found' : 'invalid_argument',
    error.message,
    { details: { field: 'attachments' } },
  );
}

export interface ChatInScope extends CloudChatAccess {
  readonly createdAt: Date;
}

/**
 * A caller outside a connection, such as an agent action acting as its
 * chat's owner: only the user `chatInScope` resolves access for.
 */
export interface ChatViewer {
  readonly user: Pick<CurrentAccountUser, 'id' | 'isAnonymous'>;
}

/**
 * The chat when the caller holds `capability` on it, as the cloud routes
 * check, and it belongs to the task `scope` names; not_found otherwise.
 * `anyTask` skips the task match, for a change that names the chat alone.
 */
export async function chatInScope(
  session: ChatViewer,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  chatId: string,
  capability: 'VIEW' | 'PROMPT',
  { anyTask = false }: { readonly anyTask?: boolean } = {},
): Promise<ChatInScope> {
  const access = isUuid(chatId)
    ? await resolveCloudChatAccess(session.user, chatId)
    : null;
  const row =
    access === null
      ? null
      : await prisma.cloudChat.findUnique({
          where: { externalId: access.chat.chatId },
          select: { taskChatExternalId: true, createdAt: true },
        });
  if (
    access === null ||
    row === null ||
    !access.actor.capabilities.includes(capability) ||
    // Cloud ids are lowercase UUIDs; a client may send any case.
    access.chat.workspaceId !== scope.workspaceId.toLowerCase() ||
    (!anyTask &&
      (row.taskChatExternalId ?? access.chat.chatId) !==
        scope.worktreeId.toLowerCase())
  )
    throw refuse('not_found', 'The chat was not found.');
  return { ...access, createdAt: row.createdAt };
}

/** A v1 chat's terminal Core status, as REST's loadChatStatus reports it. */
const V1_TERMINAL_STATUS: Readonly<
  Record<TerminalChatSessionStatus, RuntimeStatus>
> = {
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  TIMED_OUT: 'interrupted',
  STALE: 'interrupted',
  EXPIRED: 'interrupted',
  TERMINATED: 'interrupted',
};

/** A conversation v1 chat has no Core queue: only its session status is known. */
async function v1Status(chat: CloudChatAccess['chat']): Promise<RuntimeStatus> {
  try {
    const session = await getCoreFacade().getAgentSession(
      chat.accountId,
      chat.coreAgentSessionId,
    );
    if (isLiveCoreSession(session)) return 'streaming';
    const terminal = terminalChatSessionStatus(session.status);
    return terminal === null ? 'idle' : V1_TERMINAL_STATUS[terminal];
  } catch (error) {
    if (!(error instanceof CoreApiError)) throw error;
    throw new WebCoreError({
      kind: 'unavailable',
      message: 'The chat status is unavailable.',
      retry: { kind: 'same_request' },
    });
  }
}

const list = defineWebCoreOperation(
  'core.chat.list',
  CORE_QUERY_DEFINITIONS['core.chat.list'],
  async ({ session, params }) => {
    assertServedScope(session, params.scope, ['workspaceId', 'worktreeId']);
    // Both are UUID columns: any other id names no chat.
    if (!isUuid(params.scope.workspaceId) || !isUuid(params.scope.worktreeId))
      return { items: [], nextCursor: null };
    // Read before the chats, so a change after it reaches core.chat.events.
    const revision = await chatFeedHead(params.scope.worktreeId.toLowerCase());
    const page = await listTaskChats(
      session.user.id,
      params.scope.workspaceId,
      params.scope.worktreeId,
      {
        pageSize: params.pageSize ?? 100,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
      },
    ).catch((error: unknown) => {
      if (error instanceof AgentPortError)
        throw refuse('invalid_argument', error.message);
      throw error;
    });
    return {
      items: page.items.map((chat) => ({
        chatId: chat.chatId,
        workspaceId: chat.workspaceId,
        worktreeId: chat.taskId,
        title: chat.title ?? '',
        state: chat.state,
        // The task's revision, as core.chat.snapshot.get and core.chat.events.
        revision,
        modelId: chat.modelId,
        createdAt: chat.createdAt.toISOString(),
      })),
      nextCursor: page.nextCursor,
    };
  },
);

/** The most chats of a task one snapshot reads questions for. */
const MAX_QUESTION_CHATS = 100;

/** A chat's unanswered questions, as core.chat.events upserts them. */
async function chatPendingQuestions(chat: CloudChatAccess['chat']): Promise<
  {
    requestId: string;
    chatId: string;
    questions: CanopyJsonValue[];
    toolUseId?: string;
    deferredAt?: string;
  }[]
> {
  const [{ listCloudChatInteractions }, { secretRequestAsQuestions }] =
    await Promise.all([
      import('@/lib/cloud/cloud-chat-interactions'),
      import('@/lib/cloud/agent-interaction-wire'),
    ]);
  const pending = await listCloudChatInteractions(chat);
  return pending.flatMap((interaction) => {
    if (interaction.kind === 'approval') return [];
    // JSON as the wire carries it: an absent optional field drops out. A
    // secret request is one question whose `secretRequest` holds the form
    // (metadata only), which an older client shows as asking it to update.
    const questions: CanopyJsonValue[] = JSON.parse(
      JSON.stringify(
        interaction.kind === 'question'
          ? interaction.questions
          : secretRequestAsQuestions(interaction),
      ),
    );
    return [
      {
        requestId: interaction.id,
        chatId: chat.chatId,
        questions,
        ...(interaction.toolCallId === null
          ? {}
          : { toolUseId: interaction.toolCallId }),
        // REG-3134; the snapshot's question entries take extra fields.
        ...(interaction.deferredAt
          ? { deferredAt: interaction.deferredAt }
          : {}),
      },
    ];
  });
}

/**
 * The task's other live chats the caller may view: the access check is the
 * one `chatInScope` applies to the opened chat. One that could not be
 * checked is returned by id alone, so its questions are named unread.
 */
async function otherTaskChats(
  session: WebCoreSession,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  openedChatId: string,
): Promise<(CloudChatAccess['chat'] | { readonly unreadChatId: string })[]> {
  const taskId = scope.worktreeId.toLowerCase();
  if (!isUuid(scope.workspaceId) || !isUuid(taskId)) return [];
  const rows = await prisma.cloudChat.findMany({
    where: {
      provisioningState: 'READY',
      delegationClaimedAt: null,
      purgedAt: null,
      archivedAt: null,
      externalId: { not: openedChatId },
      workspace: {
        externalId: scope.workspaceId.toLowerCase(),
        archivedAt: null,
        purgedAt: null,
      },
      OR: [
        { externalId: taskId, taskChatExternalId: null },
        { taskChatExternalId: taskId },
      ],
    },
    select: { externalId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_QUESTION_CHATS,
  });
  const chats = await Promise.all(
    rows.map(({ externalId }) =>
      chatInScope(session, scope, externalId, 'VIEW').then(
        ({ chat }) => chat,
        (error: unknown) =>
          // A chat the caller may not view is not theirs to be asked about.
          error instanceof WebCoreError && error.payload.kind === 'not_found'
            ? null
            : { unreadChatId: externalId },
      ),
    ),
  );
  return chats.filter((chat) => chat !== null);
}

/**
 * The snapshot's unanswered questions: every live chat's in a task-scope
 * read, the opened chat's in a chat-scope one. A failed read names its chat
 * instead of reading as no questions, so a client keeps what it shows.
 */
async function scopePendingQuestions(
  session: WebCoreSession,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  opened: CloudChatAccess['chat'],
  taskScope: boolean,
): Promise<{
  pendingQuestions: Awaited<ReturnType<typeof chatPendingQuestions>>;
  unreadQuestionChatIds: string[];
}> {
  const chats = [
    opened,
    ...(taskScope ? await otherTaskChats(session, scope, opened.chatId) : []),
  ];
  const reads = await Promise.all(
    chats.map(async (chat) => {
      if ('unreadChatId' in chat) return { unreadChatId: chat.unreadChatId };
      try {
        return { questions: await chatPendingQuestions(chat) };
      } catch {
        return { unreadChatId: chat.chatId };
      }
    }),
  );
  return {
    pendingQuestions: reads.flatMap((read) => read.questions ?? []),
    unreadQuestionChatIds: reads.flatMap((read) =>
      read.unreadChatId === undefined ? [] : [read.unreadChatId],
    ),
  };
}

/** JSON as the wire carries it: an absent optional field drops out. */
function wireJson(value: object): CanopyJsonValue {
  return JSON.parse(JSON.stringify(value));
}

/**
 * The harness the chat runs on, as the web's model picker reads it: Core's
 * binding for the model that last answered (CAN-6761). Null when no turn has
 * answered in the snapshot's messages, the model names no binding, or the
 * read fails: a client then restricts nothing, as the web's picker does.
 * The one derivation for both core.chat.snapshot.get and the chat events
 * feed (CAN-6777), so the two never disagree.
 */
export async function capturedHarness(
  chat: OwnedChat,
  messages: ConversationSnapshot['messages'],
): Promise<AiGatewayHarness | null> {
  // Core lists the snapshot's messages oldest first.
  const answered = messages.findLast(
    (message) =>
      message.role === 'ASSISTANT' &&
      readCoreMessageModel(message.model) !== undefined,
  );
  const modelDefinitionId =
    answered === undefined
      ? undefined
      : readCoreMessageModel(answered.model)?.id;
  if (modelDefinitionId === undefined) return null;
  try {
    return (
      (await answeredModelHarness(chat.accountId, modelDefinitionId)) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * The opened chat's settings as the chat row and Core hold them. The web
 * core serves no provider, speed, approval or interface mode for a cloud
 * chat (the window holds them), and refuses plan mode.
 */
function tabSettings(
  chat: OwnedChat,
  executionHarness: AiGatewayHarness | null,
): CoreChatTabSettings {
  return {
    model: chat.modelDefinitionId ?? null,
    providerId: null,
    executionHarness,
    modelSelectionMode: chat.modelSelectionMode === 'auto' ? 'auto' : 'manual',
    thinkingLevel: chat.thinkingLevel ?? null,
    speed: null,
    planMode: false,
    approvalMode: null,
    interfaceMode: null,
    customTitle: null,
  };
}

const snapshot = defineWebCoreOperation(
  'core.chat.snapshot.get',
  CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
  async ({ session, params }) => {
    assertServedScope(session, params.scope, ['workspaceId', 'worktreeId']);
    // The task's revision (core.chat.events), read before the chat so a
    // change after this read reaches the client as the next item; returned
    // only once the chat is authorized below.
    const revision = await chatFeedHead(params.scope.worktreeId.toLowerCase());
    const access = await chatInScope(
      session,
      params.scope,
      params.chatId ?? params.scope.worktreeId,
      'VIEW',
    );
    const { chat, createdAt } = access;
    // Read beside the conversation; it never fails the snapshot (CAN-6766).
    const sandbox = chatSnapshotSandbox(chat);
    // The opened chat only: the task's chats come from core.chat.list, and
    // transcript reads arrive with CAN-4157's cursor contract.
    const openedWith = (settings?: CoreChatTabSettings) => ({
      workspaceId: params.scope.workspaceId,
      worktreeId: params.scope.worktreeId,
      tabs: {
        activeTabId: chat.chatId,
        items: [
          {
            chatId: chat.chatId,
            title: chat.title ?? '',
            kind: 'chat' as const,
            createdAt: createdAt.toISOString(),
            modelId: chat.modelDefinitionId ?? null,
            ...(settings === undefined ? {} : { settings }),
          },
        ],
      },
      archives: [],
    });
    if (chat.protocolVersion !== 2)
      return {
        // shortcut: a v1 chat reads no transcript here, so it names no
        // harness and its picker is not restricted (CAN-6761); upgrade if
        // v1 chats still take model picks.
        ...openedWith(),
        revision,
        runtimeByChatId: {
          [chat.chatId]: { status: await v1Status(chat), queuedMessageIds: [] },
        },
        queue: [],
        sandbox: await sandbox,
      };
    // Revision 3 asked for the conversation too: the REST body, from the
    // same load the runtime below reads (CAN-6863).
    const withConversation =
      params.revision === CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION &&
      params.conversation === true;
    const loaded = await (
      withConversation
        ? loadConversationSnapshotBody(access)
        : loadOwnedConversationSnapshot(chat)
    ).catch((error: unknown) =>
      translated(error, false, conversationRouteError),
    );
    const conversation = loaded.snapshot;
    const runtime = runtimeOf(conversation);
    // Unanswered questions, so a client opening mid-question can answer
    // them. A failed read names its chat and never fails the snapshot.
    const [{ pendingQuestions, unreadQuestionChatIds }, executionHarness] =
      await Promise.all([
        scopePendingQuestions(
          session,
          params.scope,
          chat,
          params.chatId === undefined,
        ),
        capturedHarness(chat, conversation.messages),
      ]);
    const opened = openedWith(tabSettings(chat, executionHarness));
    // In Core's queue order (decimal strings, compared exactly).
    const queued = conversation.turns
      .filter((turn) => turn.status === 'QUEUED')
      .sort((left, right) =>
        BigInt(left.queueOrder) < BigInt(right.queueOrder) ? -1 : 1,
      );
    // JSON as the wire carries it: an absent optional field drops out.
    const tasks: CanopyJsonValue[] | undefined =
      conversation.tasks === undefined
        ? undefined
        : JSON.parse(JSON.stringify(conversation.tasks));
    const messages = new Map(
      conversation.messages.map((message) => [message.id, message]),
    );
    const holds = {
      hold: conversation.capabilities?.backgroundWorkHold,
      holdPreview: conversation.capabilities?.backgroundWorkHoldPreview,
    };
    return {
      ...opened,
      revision,
      // Revision 2 only: a client that does not ask reads revision 1 as it was.
      ...(params.revision === undefined
        ? {}
        : { sessionId: conversation.sessionId }),
      runtimeByChatId: {
        [chat.chatId]: runtime,
      },
      queue: [
        {
          chatId: chat.chatId,
          // As Core gives it: queue commands compare it (CAN-6509).
          stateVersion: conversation.stateVersion,
          sessionId: conversation.sessionId,
          entries: queued.map((turn) => {
            const message = messages.get(turn.userMessageId);
            const { agentSent, watcherFired, restartHeldChanges, ...display } =
              queuedTurnDisplay(turn, message, holds);
            return {
              id: turn.turnId,
              origin: 'portal' as const,
              // shortcut: 0 (and no text) when the queued prompt fell outside
              // the snapshot's message window; upgrade once Core's turn
              // carries its enqueue time, or the snapshot pins every queued
              // turn's prompt.
              enqueuedAtMs:
                message === undefined ? 0 : Date.parse(message.createdAt),
              ...(turn.revision === undefined
                ? {}
                : { revision: turn.revision }),
              ...display,
              clientRequestId: turn.clientRequestId,
              messageId: turn.userMessageId,
              queueOrder: turn.queueOrder,
              // Core's wake turns carry an origin; a user's prompt has none.
              ...(turn.origin === undefined ? {} : { wake: true as const }),
              ...(agentSent === undefined
                ? {}
                : { agentSent: wireJson(agentSent) }),
              ...(watcherFired === undefined
                ? {}
                : { watcherFired: wireJson(watcherFired) }),
              ...(restartHeldChanges === undefined
                ? {}
                : { restartHeldChanges: [...restartHeldChanges] }),
            };
          }),
        },
      ],
      // The agent task lineage (parentTaskId, spawnTurnId) recovery reads;
      // absent when the chat's agent tasks are off.
      ...(tasks === undefined ? {} : { tasks }),
      ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
      ...(unreadQuestionChatIds.length === 0 ? {} : { unreadQuestionChatIds }),
      ...('body' in loaded ? conversationField(loaded.body) : {}),
      sandbox: await sandbox,
    };
  },
);

/**
 * The asked-for conversation as JSON, or why it is left out: one larger
 * than the cap is read over REST instead (CAN-6863).
 */
function conversationField(body: Record<string, unknown>): {
  readonly conversation?: CanopyJsonValue;
  readonly conversationOmitted?: 'too_large' | 'unreadable';
} {
  const json = JSON.stringify(body);
  if (
    Buffer.byteLength(json, 'utf8') > CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES
  )
    return { conversationOmitted: 'too_large' };
  const conversation: CanopyJsonValue = JSON.parse(json);
  // Checked as the result schema checks it, so a conversation it can't read
  // (nested too deep) never fails the whole snapshot.
  return CoreChatSnapshotGetResultSchema.shape.conversation.safeParse(
    conversation,
  ).success
    ? { conversation }
    : { conversationOmitted: 'unreadable' };
}

const CREATE_FIELDS = new Set(['type', 'tabId', 'title']);
/** Revision 2 serves the REST create's own fields too (CAN-6924). */
const CLOUD_CREATE_FIELDS = new Set([
  ...CREATE_FIELDS,
  'model',
  'modelConfig',
  'pluginSelections',
  'sidebarItemGroupId',
  'modelSelectionMode',
  'cloudWorktreeId',
]);
const CLOUD_CREATE_MODEL_FIELDS = new Set(['thinkingLevel', 'fastMode']);

type CreateChatTab = Extract<
  z.output<
    (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.create']['params']
  >['action'],
  { type: 'chat.create_tab' }
>;

/** A revision 2 tab's fields as the REST create reads them, checked by its parser. */
function cloudCreateRequest(action: CreateChatTab) {
  const parsed = parseCloudChatCreateRequest({
    title: action.title,
    modelDefinitionId: action.model,
    thinkingLevel: action.modelConfig?.thinkingLevel,
    fastMode: action.modelConfig?.fastMode,
    pluginSelections: action.pluginSelections,
    sidebarItemGroupId: action.sidebarItemGroupId,
    modelSelectionMode:
      action.modelSelectionMode === 'auto' ? 'AUTO' : undefined,
    worktreeId: action.cloudWorktreeId,
  });
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  return parsed.request;
}

/** A create failure as the REST create route and its cloudRoute wrapper answer it. */
async function createServiceError(error: unknown): Promise<never> {
  if (error instanceof CloudChatActorInputError)
    return translated(error, true, () => null);
  if (error instanceof WebCoreError) throw error;
  // Loaded on use: the route mappings bring the cloud services and auth.
  const [{ cloudRouteFailureResponse }, { refusal }] = await Promise.all([
    import('@/lib/observability/api-route'),
    import('@/lib/web-core/worktree-recovery'),
  ]);
  throw await refusal(
    cloudChatCreateErrorResponse(error) ??
      (await cloudRouteFailureResponse(
        error,
        'workspaces/[workspaceId]/chats',
        'POST',
      )),
    true,
  );
}

const create = defineWebCoreOperation(
  'core.chat.create',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
  async ({ session, params }) => {
    const { action } = params;
    if (action.type !== 'chat.create_tab')
      throw unservedFields(['action.type'], {
        reason: 'file_tabs_unsupported',
      });
    const cloud = params.revision !== undefined;
    const unsupported = [
      ...extraFields(action, cloud ? CLOUD_CREATE_FIELDS : CREATE_FIELDS, ''),
      ...(cloud && action.modelConfig !== undefined
        ? extraFields(
            action.modelConfig,
            CLOUD_CREATE_MODEL_FIELDS,
            'modelConfig.',
          )
        : []),
      ...(params.expectedRevision === undefined ? [] : ['expectedRevision']),
      ...(params.expectedTabRevision === undefined
        ? []
        : ['expectedTabRevision']),
    ];
    if (unsupported.length > 0) throw unservedFields(unsupported);
    if (!isUuid(action.tabId))
      throw refuse('invalid_argument', 'A cloud chat tabId must be a UUID.', {
        details: { field: 'action.tabId', format: 'uuid' },
      });
    const request = cloud ? cloudCreateRequest(action) : {};
    if (
      action.title !== undefined &&
      action.title.length > MAX_CLOUD_CHAT_TITLE_LENGTH
    )
      throw refuse('invalid_argument', 'The chat title is too long.', {
        details: {
          field: 'action.title',
          maxLength: MAX_CLOUD_CHAT_TITLE_LENGTH,
        },
      });
    // Cloud ids are lowercase UUIDs; a client may send any case.
    const tabId = action.tabId.toLowerCase();
    const projectId = params.projectId.toLowerCase();
    const worktreeId = params.worktreeId.toLowerCase();
    const receipt = {
      commandId: params.commandId,
      revision: 0,
      entityId: tabId,
    };
    // The tab id is the chat's external id, so a repeated create replays the
    // chat; one held elsewhere is a conflict, refused before any work.
    const held = await prisma.cloudChat.findUnique({
      where: { externalId: tabId },
      select: {
        provisioningState: true,
        archivedAt: true,
        taskChatExternalId: true,
        workspace: {
          select: { externalId: true, account: { select: { userId: true } } },
        },
      },
    });
    const conflict = {
      ...receipt,
      outcome: 'conflict' as const,
      reason: 'Another chat already uses this tab id.',
    };
    if (
      held !== null &&
      (held.workspace.account.userId !== session.user.id ||
        held.workspace.externalId !== projectId ||
        (held.taskChatExternalId ?? tabId) !== worktreeId ||
        held.archivedAt !== null)
    )
      return conflict;
    const result = await createCloudChatForActor(
      actorOf(session),
      {
        ...request,
        workspaceId: projectId,
        externalId: tabId,
        // A tab id claimed meanwhile is refused, never replaced by a new chat.
        requireExternalId: true,
        ...(action.title === undefined ? {} : { title: action.title }),
        ...(worktreeId === tabId ? {} : { taskChatExternalId: worktreeId }),
      },
      deferral(session),
    ).catch((error: unknown) => {
      if (error instanceof CloudChatExternalIdTakenError) return conflict;
      // Another create inserted this tab id first and rolled this one back
      // whole: the retry replays or re-enters the winner's claim.
      if (
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'P2002'
      )
        throw refuse(
          'unavailable',
          'Another create of this tab is in progress.',
          { retry: { kind: 'same_idempotency_key' } },
        );
      // Revision 2 keeps each route code in details.cloudCode; revision 1
      // answers as before.
      return cloud
        ? createServiceError(error)
        : translated(error, true, cloudChatCreateErrorResponse);
    });
    if (!('kind' in result)) return result;
    if (result.kind === 'producer-response')
      throw cloud
        ? await (
            await import('@/lib/web-core/worktree-recovery')
          ).refusal(result.response, true)
        : await fromResponse(result.response, true);
    if (result.kind === 'unauthorized')
      throw refuse('not_found', 'The project was not found.');
    return {
      ...receipt,
      outcome:
        held?.provisioningState === 'READY'
          ? ('already_applied' as const)
          : ('applied' as const),
      // The route's summary and groups, only for a revision 2 caller.
      ...(cloud
        ? {
            chat: record(result.chat),
            ...(result.itemGroups === undefined
              ? {}
              : { itemGroups: record(result.itemGroups) }),
          }
        : {}),
    };
  },
);

type CoreChatMessageSendParams = z.output<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.message.send']['params']
>;

type CoreChatMessageSendResult = z.output<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.message.send']['result']
>;

/** A sent message's receipt, and whether Core queued its turn behind another. */
export interface WebCoreChatSent {
  readonly receipt: CoreChatMessageSendResult;
  readonly queued: boolean;
}

const SEND_CAPABILITIES =
  CORE_INSTRUCTION_DEFINITIONS[
    'core.chat.message.send'
  ].result.shape.capabilities.unwrap();

/**
 * What the v2 send accepted the turn with, as the REST send answers it
 * (CAN-6092): `core.chat.message.send` revision 2's fields.
 */
function acceptedFacts(
  accepted: Awaited<ReturnType<typeof sendCloudConversationTurnForActor>>,
): Partial<CoreChatMessageSendResult> {
  const {
    capabilityBundles,
    capabilityBundleStateVersion,
    autoRouting,
    modelRoutingNotice,
  } = accepted;
  return {
    sessionId: accepted.sessionId,
    modelDefinitionId: accepted.modelDefinitionId,
    modelSelectionMode: accepted.modelSelectionMode,
    ...(autoRouting === undefined ? {} : { autoRouting }),
    ...(modelRoutingNotice === undefined ? {} : { modelRoutingNotice }),
    ...(capabilityBundles === undefined ||
    capabilityBundleStateVersion === undefined
      ? {}
      : {
          // As the route serializes it.
          capabilities: SEND_CAPABILITIES.parse(
            JSON.parse(
              JSON.stringify({
                capabilityBundles,
                capabilityBundleStateVersion,
                capabilitySelections: accepted.capabilitySelections,
                inheritedCapabilitySelections:
                  accepted.inheritedCapabilitySelections,
                capabilityDefaultsRevision: accepted.capabilityDefaultsRevision,
                capabilityUnavailable: accepted.capabilityUnavailable,
                capabilityPruned: accepted.capabilityPruned,
                warnings: accepted.warnings ?? [],
              }),
            ),
          ),
        }),
  };
}

/**
 * `core.chat.message.send` with its checks, for the operation and for a
 * trusted server caller. `agentSender` is the agent the turn is sent as (a
 * cloud pipeline run's step, CAN-6086); only a server caller supplies it,
 * never the wire.
 */
export async function sendWebCoreChatMessage(
  session: WebCoreSession,
  params: CoreChatMessageSendParams,
  trusted: {
    readonly agentSender?: CloudTurnSender;
    /** A trusted caller's withdrawal of the send (a cloud run's step). */
    readonly signal?: AbortSignal;
    /** A scheduled run's step sends it (CAN-10104). */
    readonly unattended?: boolean;
  } = {},
): Promise<WebCoreChatSent> {
  // CAN-9909 SO-1: only the desktop's own core-daemon reads agent-sender
  // facts, from its proven peer; refused here, never sent as the person's.
  if (params.agentSend !== undefined)
    throw refuse(
      'capability_unavailable',
      'An agent-sent message is accepted only from the desktop app that checks its sender.',
      { details: { reason: 'agent_sender_unverifiable' } },
    );
  // CAN-9908: main's own send's facts (a desktop Resume, watcher delivery or
  // delegate request) are the desktop daemon's only; refused, never dropped.
  if (params.hostSend !== undefined)
    throw refuse(
      'capability_unavailable',
      'Only the desktop app can send this message on its own behalf.',
      { details: { reason: 'host_send_untrusted' } },
    );
  // A send pressed under another account never reaches this session's chat,
  // even one both accounts can reach (CAN-6828).
  if (
    params.expectedPrincipalId !== undefined &&
    params.expectedPrincipalId !== session.user.externalId
  )
    throw refuse(
      'failed_precondition',
      'This message was sent from another account.',
      { code: 'core.chat.message.accountChanged' },
    );
  let queued = false;
  const unsupported = [
    ...(params.expectedRevision === undefined ? [] : ['expectedRevision']),
    ...(params.origin === undefined ? [] : ['origin']),
    ...(params.initiationSource === undefined ? [] : ['initiationSource']),
    ...(params.trackedPlanImplementation === undefined
      ? []
      : ['trackedPlanImplementation']),
    ...(params.planReviewApproval === undefined ? [] : ['planReviewApproval']),
    // Codex-only settings the cloud send does not take.
    ...(params.modelConfig?.contextWindow === undefined
      ? []
      : ['modelConfig.contextWindow']),
    ...(params.modelConfig?.speed === undefined ? [] : ['modelConfig.speed']),
  ];
  if (unsupported.length > 0) throw unservedFields(unsupported);
  assertServedScope(session, params.scope, ['workspaceId', 'worktreeId']);
  // Null (revision 4) resets thinking to the model's default, as REST's null.
  const thinkingLevel = params.modelConfig?.thinkingLevel;
  if (
    thinkingLevel !== undefined &&
    thinkingLevel !== null &&
    !isCoreThinkingLevel(thinkingLevel)
  )
    throw refuse('invalid_argument', 'Unsupported thinking level.', {
      details: { field: 'modelConfig.thinkingLevel' },
    });
  // The message's own settings, as the REST send takes them (CAN-6092).
  const settings = {
    ...(params.model === undefined ? {} : { modelDefinitionId: params.model }),
    ...(params.modelConfig?.fastMode === undefined
      ? {}
      : { fastMode: params.modelConfig.fastMode }),
    ...(params.fileReferences === undefined
      ? {}
      : { fileReferences: params.fileReferences }),
  };
  // Core dedups a turn by this id, and core.chat.send.receipt finds it,
  // in the lowercase form the receipt schema takes.
  if (!isUuid(params.commandId))
    throw refuse('invalid_argument', 'A cloud chat commandId must be a UUID.', {
      details: { field: 'commandId', format: 'uuid' },
    });
  const commandId = params.commandId.toLowerCase();
  const access = await chatInScope(
    session,
    params.scope,
    params.chatId,
    'PROMPT',
  );
  const cloudAttachments = await attachmentRefs(access, params.attachments);
  // `uncertain` checks Core for an accepted turn before the spend and
  // admission gates, at the cost of a history read.
  const attempt = async (
    uncertain: boolean,
  ): Promise<CoreChatMessageSendResult> => {
    if (access.chat.protocolVersion === 2) {
      const accepted = await sendCloudConversationTurnForActor(
        actorOf(session),
        {
          access,
          clientRequestId: commandId,
          content: params.text,
          ...settings,
          ...(thinkingLevel === undefined
            ? {}
            : { thinkingEffort: thinkingLevel }),
          ...(cloudAttachments === undefined ? {} : { cloudAttachments }),
          ...(uncertain ? { retryUncertain: true } : {}),
          ...(trusted.agentSender === undefined
            ? {}
            : { agentSender: trusted.agentSender }),
          ...(trusted.unattended === true ? { unattended: true } : {}),
        },
        sendOptions(session, trusted.signal),
      );
      queued = accepted.turn.status === 'QUEUED';
      return {
        commandId,
        revision: revisionOf(accepted.acceptedStateVersion),
        outcome: accepted.replayed
          ? ('already_applied' as const)
          : ('applied' as const),
        entityId: accepted.turn.turnId,
        messageId: accepted.message.id,
        // Only for a caller that asked for revision 2 (protocol rule 5).
        ...(params.revision === undefined ? {} : acceptedFacts(accepted)),
      };
    }
    // A conversation v1 chat has no thinking reset.
    if (thinkingLevel === null)
      throw unservedFields(['modelConfig.thinkingLevel']);
    const sent = await sendCloudChatMessageForActor(
      actorOf(session),
      {
        chat: access.chat,
        text: params.text,
        clientRequestId: commandId,
        ...settings,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(cloudAttachments === undefined ? {} : { cloudAttachments }),
        ...(uncertain ? { replayHint: true } : {}),
        ...(trusted.agentSender === undefined
          ? {}
          : { agentSender: trusted.agentSender }),
        ...(trusted.unattended === true ? { unattended: true } : {}),
      },
      sendOptions(session, trusted.signal),
    );
    return {
      commandId,
      revision: 0,
      outcome: sent.replayed
        ? ('already_applied' as const)
        : ('applied' as const),
      messageId: sent.message.id,
    };
  };
  try {
    // A resend whose answer was lost (revision 4) looks for its accepted turn
    // first, as REST's retryUncertain does, so it replays its first bundle.
    if (params.retryUncertain === true)
      return { receipt: await attempt(true), queued };
    try {
      return { receipt: await attempt(false), queued };
    } catch (error) {
      // A gate refused before Core. The protocol carries no retry hint, so
      // this may be a lost response's retry: ask Core first, once.
      // A superseded send stays refused: asking Core again changes nothing.
      if (
        error instanceof CoreApiError ||
        error instanceof ChatSendSupersededError ||
        error instanceof ChatSendSupersedePendingError ||
        !sendRouteError(error)
      )
        throw error;
      return { receipt: await attempt(true), queued };
    }
  } catch (error) {
    if (
      error instanceof CoreApiError &&
      error.status === 409 &&
      error.code === 'IDEMPOTENCY_CONFLICT'
    )
      throw refuse(
        'invalid_argument',
        'The commandId was already used for another message.',
      );
    if (error instanceof CloudChatAttachmentError)
      throw await attachmentRefusal(error);
    // Superseded (CAN-6856): only a settled supersede refuses for good. No
    // code: shipped clients check send errors against a closed code list, and
    // an unknown one reads as an internal error that never retries. REST's
    // code rides in details, so the web keeps this copy (CAN-6924).
    if (error instanceof ChatSendSupersededError)
      throw refuse(
        'failed_precondition',
        'This message was replaced by a later send and was not sent.',
        { details: { cloudCode: 'message_superseded' } },
      );
    // A supersede is running and may yet find this send applied: retry with
    // the same command, never treat it as refused.
    if (
      error instanceof ChatSendSupersedePendingError ||
      isCoreCommandFencedError(error)
    )
      throw refuse(
        'unavailable',
        'This message is being checked against a later send. Try again in a moment.',
        { retry: { kind: 'same_idempotency_key', delayMs: 1000 } },
      );
    // Revision 2 keeps the route's code, which the composer's copy and retry
    // rules read as they read the REST send's. A rebuild's refusal keeps it at
    // any revision: a client resends the send only on that code (REG-3119).
    return translated(
      error,
      true,
      sendRouteError,
      params.revision !== undefined ||
        (error instanceof CloudWorktreeError &&
          error.code === 'cloud-worktree-recovery-in-progress'),
    );
  }
}

const send = defineWebCoreOperation(
  'core.chat.message.send',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
  async ({ session, params }): Promise<CoreChatMessageSendResult> =>
    (await sendWebCoreChatMessage(session, params)).receipt,
);

/**
 * The turn that accepted `commandId` in the chat's current session or, newest
 * first, a session it ran on before, such as one a worktree rebuild replaced.
 */
async function acceptedInLineage(
  chat: CloudChatAccess['chat'],
  commandId: string,
): Promise<{
  readonly receipt: ConversationAcceptedTurn;
  readonly current: boolean;
} | null> {
  const found = await acceptedClientRequest(chat, commandId);
  if (found !== null) return { receipt: found.receipt, current: true };
  const earlier = (await chatLineageSessionIds(chat)).filter(
    (sessionId) => sessionId !== chat.coreAgentSessionId,
  );
  for (const sessionId of earlier.reverse()) {
    const prior = await acceptedClientRequest(
      { ...chat, coreAgentSessionId: sessionId },
      commandId,
    );
    if (prior !== null) return { receipt: prior.receipt, current: false };
  }
  return null;
}

const receipt = defineWebCoreOperation(
  'core.chat.send.receipt',
  CORE_QUERY_DEFINITIONS['core.chat.send.receipt'],
  async ({ session, params }) => {
    // The cloud keeps no send fingerprint to compare an identity against.
    if (params.identity !== undefined) throw unservedFields(['identity']);
    assertServedScope(session, params.scope, [
      'workspaceId',
      'worktreeId',
      'chatId',
    ]);
    const { chat } = await chatInScope(
      session,
      params.scope,
      params.scope.chatId,
      'VIEW',
    );
    if (chat.protocolVersion !== 2)
      throw refuse(
        'failed_precondition',
        'Send receipts are kept for conversation v2 chats only.',
        {
          code: 'core.chat.send.receipt.invalidState',
          details: { reason: 'conversation_v1' },
        },
      );
    const found = isUuid(params.commandId)
      ? await acceptedInLineage(chat, params.commandId).catch(
          (error: unknown) => translated(error, false, conversationRouteError),
        )
      : null;
    if (found === null) {
      // Accepted nowhere, and supersede settled that it never will be
      // (CAN-6856). Read after Core, so a send Core took first reads applied.
      // Revision 1's receipt carries no code: a client built before this
      // parses it strictly, and must read the refusal, not an invalid answer.
      if (
        isUuid(params.commandId) &&
        (await prismaChatCommandFenceStore.fenceState(
          chat.chatId,
          params.commandId.toLowerCase(),
        )) === 'settled'
      )
        return {
          outcome: 'matched' as const,
          receipt: {
            commandId: params.commandId,
            revision: 0,
            outcome: 'rejected' as const,
          },
        };
      return { outcome: 'missing' as const };
    }
    return {
      outcome: 'matched' as const,
      receipt: {
        commandId: params.commandId,
        // An earlier session's state version is no revision of this chat's.
        revision: found.current
          ? revisionOf(found.receipt.acceptedStateVersion)
          : 0,
        outcome: 'applied' as const,
        entityId: found.receipt.turn.turnId,
        messageId: found.receipt.message.id,
      },
    };
  },
);

/**
 * `core.chat.send.supersede` (CAN-6856): stops a send the composer gave up
 * on, so sending its text again never runs it twice. See
 * `cloud-chat-command-fence.ts` for why no send applies after `superseded`.
 * No `available` predicate: it opens nothing beyond the chat send surface
 * the connection's cloud surface gate already covers, and a Core
 * without fences answers `capability_unavailable` itself.
 */
const supersede = defineWebCoreOperation(
  'core.chat.send.supersede',
  CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS['core.chat.send.supersede'],
  async ({ session, params }) => {
    assertServedScope(session, params.scope, ['workspaceId', 'worktreeId']);
    // As the send takes it: Core keys the turn by this id.
    if (!isUuid(params.commandId))
      throw refuse(
        'invalid_argument',
        'A cloud chat commandId must be a UUID.',
        {
          details: { field: 'commandId', format: 'uuid' },
        },
      );
    const commandId = params.commandId.toLowerCase();
    const { chat } = await chatInScope(
      session,
      params.scope,
      params.chatId,
      'PROMPT',
    );
    if (chat.protocolVersion !== 2)
      throw refuse(
        'failed_precondition',
        'Only conversation v2 chats can supersede a send.',
        {
          code: 'core.chat.send.supersede.invalidState',
          details: { reason: 'conversation_v1' },
        },
      );
    // As sent: supersede fences Core under the given and the lowercase id.
    const outcome = await supersedeChatCommand({
      chatExternalId: chat.chatId,
      accountId: chat.accountId,
      commandId: params.commandId,
    }).catch((error: unknown) => {
      // It settled nothing and lifted the chat's fence: asking again may.
      if (error instanceof ChatCommandSupersedeLapsedError)
        throw refuse('unavailable', error.message, {
          retry: { kind: 'same_request' },
        });
      return translated(error, false, conversationRouteError);
    });
    if (outcome === null) throw refuse('not_found', 'The chat was not found.');
    if (outcome.outcome === 'unavailable')
      // A Core deployed before send fences. The web fence still stops a send
      // that hasn't posted yet, but the client sends again as it did before.
      throw refuse(
        'capability_unavailable',
        "This chat can't stop a send it couldn't confirm.",
        { code: 'core.chat.send.supersede.unavailable' },
      );
    if (outcome.outcome === 'applied')
      return {
        outcome: 'applied' as const,
        commandId,
        entityId: outcome.turnId,
        messageId: outcome.messageId,
      };
    return { outcome: 'superseded' as const, commandId };
  },
);

const AFTER_SNAPSHOT = {
  kind: 'after_refresh',
  resource: 'core.chat.snapshot.get',
} as const;

/** Queue, lifecycle and settings commands are the owner's, as the routes say. */
async function ownedChatInScope(
  session: WebCoreSession,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  chatId: string,
  options?: { readonly anyTask?: boolean },
): Promise<ChatInScope> {
  const access = await chatInScope(session, scope, chatId, 'PROMPT', options);
  if (!access.actor.isOwner)
    throw refuse('not_found', 'The chat was not found.');
  return access;
}

interface QueueParams {
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly commandId: string;
  readonly entryId: string;
  readonly expectedRevision?: number;
  readonly entryRevision?: number;
  readonly _meta: { readonly idempotencyKey: string };
}

const PinnedStateVersion = z.object({ stateVersion: z.string() });

/** As the desktop core answers a stale entry revision (chat-queue-service.ts). */
const QUEUE_ENTRY_REVISION_CONFLICT_REASON =
  'The queued message has changed. Read the queue again and retry.';

/**
 * A stale entryRevision, thrown inside the keyed pin so the claim is released
 * and nothing is stored: like the desktop core, a conflict writes no receipt.
 */
class StaleEntryRevision extends Error {
  constructor(readonly stateVersion: string) {
    super('The queued entry has a newer revision.');
  }
}

/**
 * A queued-turn command through Core, which compares the state version the
 * first attempt read. A client's expectedRevision is the task's revision
 * (core.chat.snapshot.get), and its entryRevision the turn's revision in that
 * read; both are checked by that first attempt, and Core's state version
 * check makes the entry's check atomic with the change.
 */
async function queueCommand(
  session: WebCoreSession,
  method: string,
  params: QueueParams,
  operation: 'edit' | 'cancel' | 'promote',
  content?: string,
  holdId?: string,
  sendNow?: {
    readonly interruptTurnId?: string;
    readonly runOnKeptSettings?: true;
  },
): Promise<z.input<typeof CoreChatCommandReceiptSchema>> {
  const { chat } = await ownedChatInScope(session, params.scope, params.chatId);
  if (chat.protocolVersion !== 2)
    throw refuse(
      'failed_precondition',
      'Queue commands need a conversation v2 chat.',
      { details: { reason: 'conversation_v1' }, retry: AFTER_SNAPSHOT },
    );
  // Queue entries are Core turns, whose ids are UUIDs.
  if (!isUuid(params.entryId))
    throw refuse('failed_precondition', 'No queued entry has this id.', {
      code: 'core.chat.entryNotQueued',
      retry: AFTER_SNAPSHOT,
    });
  try {
    // Core fingerprints the state version with the commandId, so every
    // attempt under the key sends the version the first one read: Core then
    // replays its receipt even when an attempt lost Core's response.
    // Checked under the key, so a retry after the task moved on still
    // reaches Core's replay. shortcut: queue changes do not move the task's
    // revision until Core changes join the feed (CAN-5476 part 3); until
    // then only Core's own check guards a queue change since the snapshot.
    const { stateVersion: expectedStateVersion } = await withIdempotency(
      session,
      { name: `${method}#stateVersion`, result: PinnedStateVersion },
      params._meta.idempotencyKey,
      params,
      async () => {
        if (
          params.expectedRevision !== undefined &&
          params.expectedRevision !==
            (await chatFeedHead(params.scope.worktreeId.toLowerCase()))
        )
          throw refuse('conflict', 'The task changed since that revision.', {
            code: 'core.chat.revisionConflict',
            retry: AFTER_SNAPSHOT,
          });
        const { snapshot } = await loadOwnedConversationSnapshot(chat, {
          limit: 1,
        });
        if (params.entryRevision !== undefined) {
          // The read holds every unfinished turn, whatever its limit.
          const turn = snapshot.turns.find(
            (candidate) => candidate.turnId === params.entryId,
          );
          if (turn?.status !== 'QUEUED')
            throw refuse(
              'failed_precondition',
              'The entry is no longer queued.',
              {
                code: 'core.chat.entryNotQueued',
                retry: AFTER_SNAPSHOT,
              },
            );
          // A Core before CAN-5841 keeps no turn revision to compare.
          if (turn.revision === undefined)
            throw unservedFields(['entryRevision']);
          if (turn.revision !== params.entryRevision)
            throw new StaleEntryRevision(snapshot.stateVersion);
        }
        return { stateVersion: snapshot.stateVersion };
      },
    );
    const receipt = await commandOwnedConversationTurn(
      chat,
      params.entryId,
      operation,
      {
        commandId: params.commandId,
        expectedStateVersion,
        ...(content === undefined ? {} : { content }),
        ...(holdId === undefined ? {} : { holdId }),
        ...sendNow,
      },
    );
    return {
      commandId: params.commandId,
      revision: revisionOf(receipt.stateVersion),
      outcome: receipt.replayed
        ? ('already_applied' as const)
        : ('applied' as const),
      entityId: params.entryId,
      ...(receipt.kind === 'edited' ? { messageId: receipt.message.id } : {}),
    };
  } catch (error) {
    if (error instanceof StaleEntryRevision)
      return {
        commandId: params.commandId,
        revision: revisionOf(error.stateVersion),
        outcome: 'conflict' as const,
        reason: QUEUE_ENTRY_REVISION_CONFLICT_REASON,
        entityId: params.entryId,
      };
    const code =
      error instanceof CoreApiError
        ? maybeParseConversationCoreError(error.body)?.code
        : undefined;
    if (code === 'CONVERSATION_VERSION_CONFLICT')
      throw refuse('conflict', 'The chat changed since that revision.', {
        code: 'core.chat.revisionConflict',
        retry: AFTER_SNAPSHOT,
      });
    if (code === 'TURN_NOT_QUEUED')
      throw refuse('failed_precondition', 'The entry is no longer queued.', {
        code: 'core.chat.entryNotQueued',
        retry: AFTER_SNAPSHOT,
      });
    // Core no longer holds this command id's first attempt: the pinned state
    // version expired, so a late retry reads the queue again (CAN-7196).
    if (
      error instanceof CoreApiError &&
      error.status === 409 &&
      error.code === 'IDEMPOTENCY_KEY_CONFLICT'
    )
      throw refuse('conflict', 'The queue changed since that attempt.', {
        code: 'core.chat.revisionConflict',
        retry: AFTER_SNAPSHOT,
        details: { reason: QUEUE_RETRY_EXPIRED_REASON },
      });
    // Core checks an edit's replay before its hold and releases the hold in
    // the edit's own commit, so an ended hold proves this command never
    // landed and never can: the one hold refusal the client may act on, by
    // Core's exact code, never its words. The answer is otherwise today's
    // (failed_precondition, no retry), with only this reason added (CAN-7196).
    if (
      error instanceof CoreApiError &&
      error.code === 'TURN_EDIT_HOLD_EXPIRED' &&
      holdId !== undefined
    )
      return translated(error, true, conversationRouteError, true).catch(
        (refusal: unknown) => {
          if (!(refusal instanceof WebCoreError)) throw refusal;
          // The kept route code stays beside the ended-hold reason.
          const { details } = refusal.payload;
          throw new WebCoreError({
            ...refusal.payload,
            details: {
              ...(typeof details === 'object' &&
              details !== null &&
              !Array.isArray(details)
                ? details
                : {}),
              reason: QUEUE_EDIT_HOLD_ENDED_REASON,
            },
          });
        },
      );
    return translated(error, true, conversationRouteError, true);
  }
}

const queueCancel = defineWebCoreOperation(
  'core.chat.queue.entry.cancel',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'],
  ({ session, params }) =>
    queueCommand(session, 'core.chat.queue.entry.cancel', params, 'cancel'),
);

const queueForce = defineWebCoreOperation(
  'core.chat.queue.entry.force',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'],
  ({ session, params }) =>
    queueCommand(
      session,
      'core.chat.queue.entry.force',
      params,
      'promote',
      undefined,
      undefined,
      // Revision 2's Send now, as REST's promote takes it (CAN-6924).
      {
        ...(params.interruptTurnId === undefined
          ? {}
          : { interruptTurnId: params.interruptTurnId }),
        ...(params.settings === 'kept' ? { runOnKeptSettings: true } : {}),
      },
    ),
);

/** A cloud acquisition is Core's hold id, a UUID. */
function holdIdOf(acquisitionId: string): string {
  if (!isUuid(acquisitionId))
    throw refuse('invalid_argument', 'A cloud acquisitionId is a UUID.', {
      details: { field: 'mutation.acquisitionId', format: 'uuid' },
    });
  return acquisitionId.toLowerCase();
}

/** Core's hold refusals, answered as the lock contract's `rejected` reasons. */
const HOLD_REJECTIONS: Readonly<Record<string, string>> =
  QUEUED_EDIT_HOLD_REJECTIONS;

/**
 * `lock` over Core's queued-edit holds, as REST's hold route calls them: the
 * first lock acquires under the call's key (so a keyed retry replays the same
 * hold), a lock naming its acquisition renews it, and an unlock releases it.
 * A lease writes no command receipt.
 */
async function queueLock(
  session: WebCoreSession,
  params: QueueParams,
  mutation: { readonly locked: boolean; readonly acquisitionId?: string },
): Promise<z.input<typeof CoreChatCommandReceiptSchema>> {
  const holdId =
    mutation.acquisitionId === undefined
      ? undefined
      : holdIdOf(mutation.acquisitionId);
  let input: QueuedTurnEditHoldInput;
  if (mutation.locked)
    input =
      holdId === undefined
        ? { operation: 'acquire', clientKey: params._meta.idempotencyKey }
        : { operation: 'renew', holdId };
  else if (holdId === undefined)
    throw refuse(
      'invalid_argument',
      'An unlock names the acquisition it releases.',
      { details: { field: 'mutation.acquisitionId' } },
    );
  else input = { operation: 'release', holdId };
  const { chat } = await ownedChatInScope(session, params.scope, params.chatId);
  if (chat.protocolVersion !== 2)
    throw refuse(
      'failed_precondition',
      'Queue commands need a conversation v2 chat.',
      { details: { reason: 'conversation_v1' }, retry: AFTER_SNAPSHOT },
    );
  const receipt = {
    commandId: params.commandId,
    revision: await chatFeedHead(params.scope.worktreeId.toLowerCase()),
    entityId: params.entryId,
    outcome: 'applied' as const,
  };
  const gone = mutation.locked
    ? {
        ...receipt,
        outcome: 'rejected' as const,
        reason:
          "The entry is not in the chat's current queue; read the snapshot again.",
      }
    : receipt;
  // Queue entries are Core turns, whose ids are UUIDs.
  if (!isUuid(params.entryId)) return gone;
  try {
    const conflict = {
      ...receipt,
      outcome: 'conflict' as const,
      reason: QUEUE_ENTRY_REVISION_CONFLICT_REASON,
    };
    // As queueCommand compares it: a queued entry at another revision moved
    // on; one Core no longer queues falls through to Core's refusal.
    const moved = async (): Promise<boolean> => {
      const { snapshot } = await loadOwnedConversationSnapshot(chat, {
        limit: 1,
      });
      const turn = snapshot.turns.find(
        (candidate) => candidate.turnId === params.entryId,
      );
      if (turn?.status !== 'QUEUED') return false;
      if (turn.revision === undefined) throw unservedFields(['entryRevision']);
      return turn.revision !== params.entryRevision;
    };
    const checked = params.entryRevision !== undefined;
    if (checked && (await moved())) return conflict;
    const hold = await holdOwnedConversationTurn(chat, params.entryId, input);
    if (!('holdId' in hold)) return receipt;
    // Core's acquire takes no revision. Once granted, Core refuses any other
    // edit of the entry (TURN_EDIT_HELD), so a read now catches the only race:
    // an edit that landed between the first read and the acquisition.
    if (checked && input.operation === 'acquire') {
      const release = () =>
        holdOwnedConversationTurn(chat, params.entryId, {
          operation: 'release',
          holdId: hold.holdId,
        });
      // A hold the caller never learns of would block the entry until its
      // lease ends, so a failed recheck releases it before failing. Core
      // retires a released key, so the caller then locks again under a new one.
      const stale = await moved().catch(async (error: unknown) => {
        if (
          await release().then(
            () => false,
            () => true,
          )
        )
          throw error;
        throw refuse(
          'unavailable',
          'The entry could not be checked after locking; read the snapshot and lock it again.',
          { retry: AFTER_SNAPSHOT },
        );
      });
      if (stale) {
        await release();
        return conflict;
      }
    }
    return {
      ...receipt,
      acquisitionId: hold.holdId,
      expiresAt: hold.expiresAt,
      // Core's clock at the grant, so a client times the lease without its own.
      serverTime: hold.serverTime,
    };
  } catch (error) {
    if (!(error instanceof CoreApiError))
      return translated(error, true, conversationRouteError);
    // Core finds turns only in the chat's current session: an entry that is
    // gone, or one an earlier session queued (REST's rebound), has no hold.
    if (error.status === 404) return gone;
    if (error.code === 'QUEUED_EDIT_HOLDS_UNSUPPORTED')
      throw refuse(
        'capability_unavailable',
        'This chat does not hold queued entries for editing.',
        {
          details: { reason: 'queued_edit_holds_unsupported' },
          retry: AFTER_SNAPSHOT,
        },
      );
    const reason =
      error.code === undefined ? undefined : HOLD_REJECTIONS[error.code];
    if (reason !== undefined)
      return { ...receipt, outcome: 'rejected', reason };
    return translated(error, true, conversationRouteError);
  }
}

const queueUpdate = defineWebCoreOperation(
  'core.chat.queue.entry.update',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'],
  async ({ session, params }) => {
    const { mutation } = params;
    if (mutation.kind === 'lock') return queueLock(session, params, mutation);
    if (mutation.kind !== 'edit')
      throw unservedFields(['mutation.kind'], {
        reason: `queue_${mutation.kind}_unsupported`,
      });
    if (mutation.inputMode !== undefined)
      throw unservedFields(['mutation.inputMode']);
    // Host attachments ride only the desktop's binding to its own core.
    if (mutation.attachments !== undefined)
      throw unservedFields(['mutation.attachments']);
    return queueCommand(
      session,
      'core.chat.queue.entry.update',
      params,
      'edit',
      mutation.text,
      mutation.acquisitionId === undefined
        ? undefined
        : holdIdOf(mutation.acquisitionId),
    );
  },
);

const CANCEL_ROW_SELECT = {
  taskChatExternalId: true,
  title: true,
  modelDefinitionId: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** A cancel's chat summary, from the chat row turn.cancel reads. */
function cancelSummary(
  chat: { readonly chatId: string; readonly workspaceId: string },
  row: Prisma.CloudChatGetPayload<{ select: typeof CANCEL_ROW_SELECT }>,
  state: 'idle' | 'running',
) {
  return {
    chatId: chat.chatId,
    workspaceId: chat.workspaceId,
    worktreeId: row.taskChatExternalId ?? chat.chatId,
    title: row.title ?? '',
    state,
    // shortcut: as on core.chat.list, not a compare-and-set token; upgrade
    // with list once the cloud chat row caches Core's state version.
    revision: 0,
    modelId: row.modelDefinitionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * New Task's first message, as REST's withdrawing cancel takes it back
 * (REG-3094): the held message first, whether or not its chat exists;
 * otherwise the owner's whole session, then the message it may have posted.
 */
async function cancelFirstMessage(
  userId: number,
  chatId: string,
  mode: 'stop' | 'dismiss',
) {
  const { withdrawCloudWorktreeFirstMessageForChat: withdraw } =
    await import('@/lib/cloud/cloud-worktrees');
  // Only Stop hands the text back for Edit; Dismiss lets it go.
  const withdrawn = (text: string | null) => ({
    withdrawn: true,
    ...(text === null || mode === 'dismiss' ? {} : { text }),
  });
  const held = await withdraw(userId, chatId, mode);
  if (held !== null)
    // The worktree reserves this chat as its root, so it is its own task.
    return {
      chatId,
      workspaceId: held.worktree.workspaceId,
      worktreeId: chatId,
      title: '',
      state: 'idle' as const,
      revision: 0,
      createdAt: new Date(held.worktree.createdAtMs).toISOString(),
      updatedAt: new Date(
        held.worktree.lastActivityAtMs ?? held.worktree.createdAtMs,
      ).toISOString(),
      firstMessage: withdrawn(held.text),
    };
  const chat = await getOwnedChat(userId, chatId);
  const row =
    chat === null
      ? null
      : await prisma.cloudChat.findUnique({
          where: { externalId: chat.chatId },
          select: CANCEL_ROW_SELECT,
        });
  if (chat === null || row === null)
    throw refuse('not_found', 'The chat was not found.');
  await cancelChatTurn(chat);
  const cancelled = await withdraw(userId, chatId, 'cancelled');
  const settled =
    cancelled !== null && mode === 'dismiss'
      ? ((await withdraw(userId, chatId, 'dismiss')) ?? cancelled)
      : cancelled;
  return {
    ...cancelSummary(chat, row, 'idle'),
    firstMessage:
      settled === null ? { withdrawn: false } : withdrawn(settled.text),
  };
}

const turnCancel = defineWebCoreOperation(
  'core.chat.turn.cancel',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'],
  async ({ session, params }) => {
    // The wire serves only the user's Stop. Another chat's agent stops a
    // turn through `stopChatTurnsForAgent`, which Core records as `agent`.
    if (params.reason !== 'user')
      throw unservedFields(['reason'], {
        reason: `cancel_${params.reason}_unsupported`,
      });
    // The owner's alone, as REST's withdrawing cancel is.
    if (params.firstMessage !== undefined)
      return cancelFirstMessage(
        session.user.id,
        params.chatId,
        params.firstMessage,
      ).catch((error: unknown) => {
        // A row with no session yet reads as no chat, as REST answers.
        if (error instanceof CloudNotFoundError)
          throw refuse('not_found', 'The chat was not found.');
        // Core's refusal, from the session cancel or the withdrawal's own.
        return translated(error, false, sendRouteError);
      });
    // Stop is open to shared PROMPT holders, as the interrupt route is.
    const access = isUuid(params.chatId)
      ? await resolveCloudChatAccess(session.user, params.chatId)
      : null;
    const row =
      access?.actor.capabilities.includes('PROMPT') === true
        ? await prisma.cloudChat.findUnique({
            where: { externalId: access.chat.chatId },
            select: CANCEL_ROW_SELECT,
          })
        : null;
    if (access === null || row === null || params.turnId === undefined)
      throw refuse('not_found', 'The chat was not found.');
    const turnId = params.turnId;
    const interrupt = () =>
      interruptChatConversationTurn(access.chat, turnId).catch(
        (error: unknown) => translated(error, false, sendRouteError),
      );
    const { outcome } = await interrupt();
    // A requested interrupt winds the turn down; superseded, another runs.
    if (outcome !== 'already_terminal')
      return cancelSummary(access.chat, row, 'running');
    // A turn Core does not run may still wait in its queue (CAN-6554).
    return cancelSummary(
      access.chat,
      row,
      await cancelQueuedTurn(access.chat, turnId, interrupt),
    );
  },
);

/** Reads of a queue that keeps changing before a Stop on it refuses. */
const QUEUED_STOP_PASSES = 3;

/**
 * Stop on a turn still waiting in the queue cancels it there, so it never
 * starts (CAN-6554); the cancel is keyed by the turn, so a repeated Stop
 * replays it. A turn that started since the first interrupt, before the read
 * or before the cancel landed, is interrupted instead. A queue that keeps changing refuses the Stop, to be retried, so
 * a turn that may still run is never reported stopped.
 */
async function cancelQueuedTurn(
  chat: CloudChatAccess['chat'],
  turnId: string,
  interrupt: () => Promise<{ readonly outcome: string }>,
): Promise<'idle' | 'running'> {
  if (chat.protocolVersion !== 2) return 'idle';
  const stopStarted = async (): Promise<'idle' | 'running'> =>
    (await interrupt()).outcome === 'already_terminal' ? 'idle' : 'running';
  for (let pass = 0; pass < QUEUED_STOP_PASSES; pass += 1) {
    const { snapshot } = await loadOwnedConversationSnapshot(chat, {
      limit: 1,
    }).catch((error: unknown) => translated(error, false, sendRouteError));
    const turn = snapshot.turns.find(
      (candidate) => candidate.turnId === turnId,
    );
    // A turn that left the queue since the first interrupt now runs.
    if (turn?.status === 'RUNNING') return stopStarted();
    if (turn?.status !== 'QUEUED') return 'idle';
    try {
      await commandOwnedConversationTurn(chat, turnId, 'cancel', {
        commandId: `stop:${turnId}`,
        expectedStateVersion: snapshot.stateVersion,
      });
      return 'idle';
    } catch (error) {
      const code =
        error instanceof CoreApiError
          ? maybeParseConversationCoreError(error.body)?.code
          : undefined;
      if (code === 'TURN_NOT_QUEUED') return stopStarted();
      if (code !== 'CONVERSATION_VERSION_CONFLICT')
        return translated(error, false, sendRouteError);
    }
  }
  throw new WebCoreError({
    kind: 'unavailable',
    message: "The chat kept changing, so Stop didn't reach its queued turn.",
    retry: { kind: 'same_request' },
  });
}

/** Envelope revisions a lifecycle command carries, which cloud chats lack. */
function revisionFields(params: {
  readonly expectedRevision?: number;
  readonly expectedTabRevision?: number;
}): string[] {
  return [
    ...(params.expectedRevision === undefined ? [] : ['expectedRevision']),
    ...(params.expectedTabRevision === undefined
      ? []
      : ['expectedTabRevision']),
  ];
}

/** The fields of `value` outside `served`, prefixed for the refusal. */
function extraFields(
  value: object,
  served: ReadonlySet<string>,
  prefix: string,
): string[] {
  return Object.keys(value)
    .filter((field) => !served.has(field))
    .map((field) => `${prefix}${field}`);
}

/** A lifecycle refusal: a state the chat cannot leave from here. */
async function lifecycleError(
  error: unknown,
  code?: 'core.chat.invalidState',
): Promise<never> {
  if (
    error instanceof CloudLifecycleConflictError ||
    error instanceof CloudWorktreeError
  )
    throw refuse('failed_precondition', error.message, {
      ...(code === undefined ? {} : { code }),
      details: {
        reason:
          error instanceof CloudWorktreeError
            ? error.code
            : 'lifecycle_conflict',
      },
      retry: AFTER_SNAPSHOT,
    });
  return translated(error, true, sendRouteError);
}

interface LifecycleScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

/**
 * The owner's chat row in the scope's project and task, archived ones
 * included (archive and restore read archived chats); not_found otherwise.
 * Inside a transaction, read through it so the call holds one connection.
 * `anyTask` skips the task match, for a close that names the chat alone.
 */
async function ownedRowInScope(
  session: WebCoreSession,
  scope: LifecycleScope,
  chatId: string,
  db: Pick<Prisma.TransactionClient, 'cloudChat'> = prisma,
  { anyTask = false }: { readonly anyTask?: boolean } = {},
): Promise<{
  readonly externalId: string;
  readonly taskChatExternalId: string | null;
  readonly archivedAt: Date | null;
  /** Set while the chat is in the Trash. */
  readonly expiresAt: Date | null;
}> {
  // Cloud ids are lowercase UUIDs; a client may send any case, and the
  // project filter is a UUID column, so any other project names no chat.
  const projectId = scope.projectId.toLowerCase();
  const row =
    isUuid(chatId) && isUuid(projectId)
      ? await db.cloudChat.findFirst({
          where: {
            externalId: chatId.toLowerCase(),
            provisioningState: 'READY',
            purgedAt: null,
            workspace: {
              externalId: projectId,
              archivedAt: null,
              purgedAt: null,
              account: { userId: session.user.id },
            },
          },
          select: {
            externalId: true,
            taskChatExternalId: true,
            archivedAt: true,
            expiresAt: true,
          },
        })
      : null;
  if (
    row === null ||
    (!anyTask &&
      (row.taskChatExternalId ?? row.externalId) !==
        scope.worktreeId.toLowerCase())
  )
    throw refuse('not_found', 'The chat was not found.');
  return row;
}

const FORK_FIELDS = new Set([
  'type',
  'sourceTabId',
  'targetTabId',
  'sourceSdkSessionId',
]);

const CONTINUE_FIELDS = new Set([...FORK_FIELDS, 'cloneMode', 'fastMode']);

/** The REST fork's conflict, its code named so the client reads its copy. */
const forkConflict = (
  message: string,
  cloudCode: 'continuation_receipt_conflict' | 'terminal_chat_state_changed',
) =>
  refuse('conflict', message, {
    code: 'core.chat.revisionConflict',
    details: { cloudCode },
    retry: AFTER_SNAPSHOT,
  });

/**
 * A fork's service failure as the REST fork answers it: the route's own
 * mapping, then its `cloudRoute` wrapper's, the route's code kept in
 * `details.cloudCode` so the page shows the route's copy. Anything neither
 * maps propagates. A lifecycle conflict keeps the lifecycle refusal.
 */
async function forkServiceError(error: unknown): Promise<never> {
  if (error instanceof CloudLifecycleConflictError)
    return lifecycleError(error);
  // Loaded on use: the route mappings bring the cloud services and auth.
  const [{ cloudRouteFailureResponse }, { refusal }] = await Promise.all([
    import('@/lib/observability/api-route'),
    import('@/lib/web-core/worktree-recovery'),
  ]);
  throw await refusal(
    cloudForkRouteErrorResponse(error) ??
      (await cloudRouteFailureResponse(error, 'chats/[chatId]/fork', 'POST')),
    true,
  );
}

/**
 * Continue an ended chat on its own tab, as REST's fork continue does
 * (CAN-2733): Core's continuation fork of the session the client saw end.
 */
async function continueInPlace(
  session: WebCoreSession,
  params: z.output<
    (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.fork']['params']
  >,
  action: (typeof params)['action'],
) {
  const unsupported = [
    ...revisionFields(params),
    ...extraFields(action, CONTINUE_FIELDS, 'action.'),
  ];
  if (unsupported.length > 0) throw unservedFields(unsupported);
  const expected = action.sourceSdkSessionId;
  if (action.targetTabId !== action.sourceTabId || expected === undefined)
    throw refuse(
      'invalid_argument',
      'An in-place continue names its own tab and the session that ended.',
      {
        details: {
          field:
            expected === undefined
              ? 'action.sourceSdkSessionId'
              : 'action.targetTabId',
        },
      },
    );
  const { chat } = await ownedChatInScope(
    session,
    { workspaceId: params.projectId, worktreeId: params.worktreeId },
    action.sourceTabId,
  );
  // Advisory label only: continueCloudChat, keyed per chat and source, is the
  // authority, and a session never moves back onto its source.
  const moved = chat.coreAgentSessionId !== expected;
  const continued = await continueCloudChat(
    session.user.id,
    chat.chatId,
    expected,
    action.fastMode,
  ).catch((error: unknown) => {
    if (
      error instanceof CloudContinuationReceiptConflictError ||
      error instanceof CloudTerminalSourceConflictError ||
      (error instanceof CoreApiError &&
        error.status === 409 &&
        // An older-format chat answers as the REST fork does (CAN-6924).
        error.code !== 'AGENT_CONVERSATION_PROTOCOL_MISMATCH')
    )
      throw forkConflict(
        'The chat changed since that session ended; read it again.',
        error instanceof CloudContinuationReceiptConflictError
          ? 'continuation_receipt_conflict'
          : 'terminal_chat_state_changed',
      );
    return forkServiceError(error);
  });
  return {
    commandId: params.commandId,
    revision: 0,
    outcome: moved ? ('already_applied' as const) : ('applied' as const),
    entityId: chat.chatId,
    ...(params.revision === undefined ? {} : { chat: record(continued) }),
  };
}

const fork = defineWebCoreOperation(
  'core.chat.fork',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
  async ({ session, params }) => {
    const { action } = params;
    if (action.cloneMode === 'in-place')
      return continueInPlace(session, params, action);
    if (action.fastMode !== undefined)
      throw refuse(
        'invalid_argument',
        'Fast mode is set only by an in-place continue.',
        { details: { field: 'action.fastMode' } },
      );
    const unsupported = [
      ...revisionFields(params),
      ...extraFields(action, FORK_FIELDS, 'action.'),
    ];
    if (unsupported.length > 0) throw unservedFields(unsupported);
    if (!isUuid(action.targetTabId))
      throw refuse(
        'invalid_argument',
        'A cloud fork targetTabId must be a UUID.',
        {
          details: { field: 'action.targetTabId', format: 'uuid' },
        },
      );
    const { chat } = await ownedChatInScope(
      session,
      { workspaceId: params.projectId, worktreeId: params.worktreeId },
      action.sourceTabId,
    );
    const claim = action.targetTabId.toLowerCase();
    // The catalog's fork onto its own tab is a replay: nothing to fork.
    if (claim === chat.chatId)
      return {
        commandId: params.commandId,
        revision: 0,
        outcome: 'already_applied' as const,
        entityId: chat.chatId,
      };
    // The target tab id is the fork's claim; the service derives the new
    // chat's id from it with the source and its session. A session the
    // client names is the one forked, as REST forks it: the service refuses
    // it unless it is current or the claim's fork was made from it. Unnamed,
    // a retry after the source moved on finds the fork under the session it
    // was made from.
    const named = action.sourceSdkSessionId;
    const sessions =
      named === undefined
        ? [
            chat.coreAgentSessionId,
            ...[...(await chatLineageSessionIds(chat))].reverse(),
          ]
        : [named];
    let sourceSessionId = named ?? chat.coreAgentSessionId;
    let held: { readonly provisioningState: string } | null = null;
    for (const sessionId of new Set(sessions)) {
      held = await prisma.cloudChat.findUnique({
        where: {
          externalId: branchForkExternalId(chat.chatId, sessionId, claim),
        },
        select: { provisioningState: true },
      });
      if (held !== null) {
        sourceSessionId = sessionId;
        break;
      }
    }
    const forked = await forkCloudChat(
      session.user.id,
      chat.chatId,
      sourceSessionId,
      claim,
    ).catch((error: unknown) => {
      if (error instanceof CloudTerminalSourceConflictError)
        throw forkConflict(error.message, 'terminal_chat_state_changed');
      return forkServiceError(error);
    });
    return {
      commandId: params.commandId,
      revision: 0,
      outcome:
        held?.provisioningState === 'READY'
          ? ('already_applied' as const)
          : ('applied' as const),
      entityId: forked.externalId,
      ...(params.revision === undefined ? {} : { chat: record(forked) }),
    };
  },
);

const archive = defineWebCoreOperation(
  'core.chat.archive',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.archive'],
  async ({ session, params }) => {
    const { action } = params;
    const unsupported = [
      ...revisionFields(params),
      ...(action.type === 'chat.archive_tab'
        ? extraFields(action, new Set(['type', 'tabId']), 'action.')
        : action.targetTabId === undefined ||
            action.targetTabId.toLowerCase() ===
              action.archiveEntryId.toLowerCase()
          ? []
          : ['action.targetTabId']),
    ];
    if (unsupported.length > 0) throw unservedFields(unsupported);
    const row = await ownedRowInScope(
      session,
      params,
      action.type === 'chat.archive_tab' ? action.tabId : action.archiveEntryId,
    );
    const receipt = (applied: boolean) => ({
      commandId: params.commandId,
      revision: 0,
      outcome: applied ? ('applied' as const) : ('already_applied' as const),
      entityId: row.externalId,
    });
    if (action.type === 'chat.archive_tab')
      return receipt(
        await archiveChatTab(session.user.id, row).catch((error: unknown) =>
          lifecycleError(error, 'core.chat.invalidState'),
        ),
      );
    if (row.taskChatExternalId !== null)
      throw refuse(
        'failed_precondition',
        'A tab comes back when its task is restored.',
        {
          code: 'core.chat.invalidState',
          details: { reason: 'tab_restore_unsupported' },
        },
      );
    if (row.archivedAt === null) return receipt(false);
    await setChatLifecycle(session.user.id, row.externalId, 'active').catch(
      (error: unknown) => lifecycleError(error, 'core.chat.invalidState'),
    );
    return receipt(true);
  },
);

const CLOSE_FIELDS = new Set(['type', 'tabId', 'mode', 'scope']);

/**
 * One tab per call, as the REST chat DELETE takes it (CAN-6109): archive
 * archives it as `core.chat.archive` does; discard moves a task's root chat
 * to the Trash, restorable until its retention ends, as that route's
 * mode=delete does. Cloud chats keep no emptiness test for discard_empty and
 * no replacement starter. No `available` predicate: like the REST route, it
 * is gated only by the cloud surface, which the connection route checks.
 */
const remove = defineWebCoreOperation(
  'core.chat.delete',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'],
  async ({ session, params }) => {
    const { action } = params;
    if (action.type !== 'chat.close_tab') throw unservedFields(['action.type']);
    const unsupported = [
      ...revisionFields(params),
      ...extraFields(action, CLOSE_FIELDS, 'action.'),
      ...(action.mode === 'discard_empty' ? ['action.mode'] : []),
    ];
    if (unsupported.length > 0) throw unservedFields(unsupported);
    // REST's trash gate on the same mode.
    if (action.mode === 'discard' && session.user.isAnonymous)
      throw refuse('unauthenticated', 'Log in to move a task to the Trash.');
    const operation = {
      name: 'core.chat.delete',
      result: CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'].result,
    };
    const key = params._meta.idempotencyKey;
    const receipt = (externalId: string, applied: boolean) => ({
      commandId: params.commandId,
      revision: 0,
      outcome: applied ? ('applied' as const) : ('already_applied' as const),
      entityId: externalId,
    });
    // Each change commits with its receipt, so a crash between them never
    // lets a retry archive or discard a chat restored since; and each checks
    // under its lock that the chat is still in this project.
    const scope = { workspaceExternalId: params.projectId.toLowerCase() };
    // A replay answers its stored receipt without the transaction below, so
    // a tab-scoped close sets its cleanup scope here (CAN-6924).
    let retired: 'chat' | 'task' = action.scope === 'tab' ? 'chat' : 'task';
    const changed = await withTransactionalIdempotency(
      session,
      operation,
      key,
      params,
      async (tx) => {
        // A tab-scoped close names the chat alone, as REST's scope=tab does:
        // a close in flight may still name the task another close's
        // promotion moved this tab out of (CAN-6924).
        const row = await ownedRowInScope(session, params, action.tabId, tx, {
          anyTask: action.scope === 'tab',
        });
        if (action.mode === 'archive') {
          if (row.archivedAt !== null) return receipt(row.externalId, false);
          // A tab closes on its own; the task's root archives the task,
          // unless the close is tab-scoped (revision 2, CAN-6924).
          retired =
            row.taskChatExternalId === null && action.scope === undefined
              ? 'task'
              : 'chat';
          await (
            retired === 'task'
              ? setChatLifecycleIn(
                  tx,
                  session.user.id,
                  row.externalId,
                  'archived',
                  scope,
                )
              : closeChatTabIn(tx, session.user.id, row.externalId, scope)
          ).catch((error: unknown) =>
            lifecycleError(error, 'core.chat.invalidState'),
          );
          return receipt(row.externalId, true);
        }
        if (row.expiresAt !== null) return receipt(row.externalId, false);
        // Only a task's root goes to the Trash, with its tabs. Refused before
        // the lock: a root's task is itself, so the locked write (which
        // refuses a chat that became a tab) never reaches another task.
        if (row.taskChatExternalId !== null)
          throw refuse(
            'failed_precondition',
            'A tab goes to the Trash with its task.',
            {
              code: 'core.chat.invalidState',
              details: { reason: 'tab_discard_unsupported' },
            },
          );
        await setChatLifecycleIn(
          tx,
          session.user.id,
          row.externalId,
          'deleted',
          scope,
        ).catch((error: unknown) =>
          lifecycleError(error, 'core.chat.invalidState'),
        );
        return receipt(row.externalId, true);
      },
    );
    // The retired chat's delegates stop once the change committed
    // (CAN-6301), outside its transaction. Best effort; never throws.
    await stopDelegatesOfRetiredChat(
      session.user.id,
      changed.entityId ?? action.tabId,
      retired,
    );
    return changed;
  },
);

const SET_MODEL_FIELDS = new Set(['type', 'tabId', 'model', 'providerType']);
const PATCH_FIELDS = new Set([
  'type',
  'tabId',
  'patch',
  'basedOnDefaultsRevision',
]);
const SETTINGS = new Set([
  'customTitle',
  'modelSelectionMode',
  'pluginSelections',
]);

/** The capability state a selection patch answers (CAN-6092). */
const UPDATE_CAPABILITIES =
  CORE_INSTRUCTION_DEFINITIONS[
    'core.chat.update'
  ].result.shape.capabilities.unwrap();

/** Stages a capability selection as the capabilities route does, answering its state. */
async function swapCapabilities(
  session: WebCoreSession,
  chat: CloudChatAccess['chat'],
  selections: unknown,
  basedOnDefaultsRevision: string | undefined,
): Promise<z.output<typeof UPDATE_CAPABILITIES>> {
  const parsed = parsePluginSelectionsInput(selections);
  if (!parsed.ok) throw refuse('invalid_argument', parsed.error);
  const ownerChat = await adoptOwnerRequestCatalogBrand(chat, session.request);
  const result = await hotSwapChatCapabilities(
    ownerChat,
    parsed.selections,
    () =>
      resolveOwnChatCapabilityProducerContext(
        ownerChat,
        session.request,
        session.user,
      ),
    basedOnDefaultsRevision,
  );
  if (result.kind === 'producer-response')
    throw await fromResponse(result.response, true);
  if (result.kind === 'unauthorized')
    throw refuse('unauthenticated', 'Log in again to change capabilities.');
  if (result.kind === 'bundle-too-large')
    throw refuse('invalid_argument', result.message);
  if (result.kind === 'conflict')
    throw refuse('conflict', result.message, {
      code: 'core.chat.revisionConflict',
      retry: AFTER_SNAPSHOT,
    });
  if (result.kind === 'defaults-changed') {
    // The route's code rides as cloudCode, as the PUT's 409 carries it.
    const refusal = new CloudWorkspaceDefaultsConflictError(
      WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
    );
    throw refuse('conflict', refusal.message, {
      code: 'core.chat.revisionConflict',
      details: { cloudCode: refusal.code },
      retry: AFTER_SNAPSHOT,
    });
  }
  // As the route serializes it.
  return UPDATE_CAPABILITIES.parse(
    JSON.parse(JSON.stringify(hotSwapAnswer(result))),
  );
}

type ChatUpdateResult = z.output<
  (typeof CORE_INSTRUCTION_DEFINITIONS)['core.chat.update']['result']
>;

const update = defineWebCoreOperation(
  'core.chat.update',
  CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
  async ({ session, params }): Promise<ChatUpdateResult> => {
    const { action } = params;
    const scope = {
      workspaceId: params.projectId,
      worktreeId: params.worktreeId,
    };
    if (action.type === 'chat.set_model') {
      // providerType is required on the wire; cloud derives the provider
      // from the model definition, so the model alone decides it.
      const unsupported = [
        ...revisionFields(params),
        ...extraFields(action, SET_MODEL_FIELDS, 'action.'),
      ];
      if (unsupported.length > 0) throw unservedFields(unsupported);
      // A model clear names the chat alone, as PATCH /cloud/chats/<id> does:
      // another window's close may have moved it to a new task (CAN-6924).
      const { chat } = await ownedChatInScope(session, scope, action.tabId, {
        anyTask: action.model === null,
      });
      // The change's own feed revision, so a client orders it among the
      // task's events (CAN-6346).
      const { summary, feedRevision } = await setChatModelInFeed(
        session.user,
        chat.chatId,
        action.model,
        // The route's code rides as cloudCode, so the page shows its copy
        // (a model the policy denies) as REST does (CAN-6924).
      ).catch((error: unknown) =>
        translated(error, true, sendRouteError, true),
      );
      return {
        commandId: params.commandId,
        revision: feedRevision,
        outcome: 'applied' as const,
        entityId: chat.chatId,
        // The chat's model as PATCH /cloud/chats/<id> answers it (CAN-6092).
        model: {
          id: summary.modelDefinitionId,
          thinkingLevel: summary.thinkingLevel,
          ...(summary.fastMode === undefined
            ? {}
            : { fastMode: summary.fastMode }),
        },
      };
    }
    if (action.type !== 'chat.patch_tab_settings')
      throw unservedFields(['action.type']);
    const settings = Object.keys(action.patch);
    const unsupported = [
      ...revisionFields(params),
      ...extraFields(action, PATCH_FIELDS, 'action.'),
      ...extraFields(action.patch, SETTINGS, 'action.patch.'),
    ];
    if (unsupported.length > 0) throw unservedFields(unsupported);
    // The cloud chat routes change one setting per request.
    if (settings.length !== 1)
      throw unservedFields(
        settings.map((field) => `action.patch.${field}`),
        { reason: 'one_setting_per_update' },
      );
    const { chat } = await ownedChatInScope(session, scope, action.tabId);
    const { patch } = action;
    // A rename moves the task's feed, and answers its revision (CAN-6346);
    // the other settings are no column the feed watches, so they answer 0.
    let revision = 0;
    let capabilities: z.output<typeof UPDATE_CAPABILITIES> | undefined;
    try {
      if (patch.customTitle !== undefined)
        ({ feedRevision: revision } = await renameChatInFeed(
          session.user.id,
          chat.chatId,
          patch.customTitle,
        ));
      else if (patch.modelSelectionMode !== undefined) {
        if (
          patch.modelSelectionMode === 'auto' &&
          !(await isModelRoutingEnabledForBrowserUser(session.user))
        )
          throw unservedFields(['action.patch.modelSelectionMode'], {
            reason: 'model_routing_unavailable',
          });
        await setChatModelSelectionMode(
          session.user.id,
          chat.chatId,
          patch.modelSelectionMode ?? 'manual',
        );
      } else
        capabilities = await swapCapabilities(
          session,
          chat,
          patch.pluginSelections,
          action.basedOnDefaultsRevision,
        );
    } catch (error) {
      return translated(error, true, sendRouteError, true);
    }
    return {
      commandId: params.commandId,
      revision,
      outcome: 'applied' as const,
      entityId: chat.chatId,
      // The state the save left, as the capabilities PUT answers it, only for
      // a caller that asked for revision 2 (CAN-6092, protocol rule 5).
      ...(capabilities === undefined || params.revision === undefined
        ? {}
        : { capabilities }),
    };
  },
);

export const WEB_CORE_CHAT_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.list': list,
  'core.chat.snapshot.get': snapshot,
  'core.chat.create': create,
  'core.chat.message.send': send,
  'core.chat.send.receipt': receipt,
  'core.chat.send.supersede': supersede,
  'core.chat.queue.entry.cancel': queueCancel,
  'core.chat.queue.entry.force': queueForce,
  'core.chat.queue.entry.update': queueUpdate,
  'core.chat.turn.cancel': turnCancel,
  'core.chat.fork': fork,
  'core.chat.archive': archive,
  'core.chat.delete': remove,
  'core.chat.update': update,
};
