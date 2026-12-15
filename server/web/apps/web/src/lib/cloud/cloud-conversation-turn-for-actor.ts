import { recordCloudMemoryTurn } from '@/lib/memory-sync/cloud-trusted-admission';
import { senderAnswersSecretRequests } from '@/lib/cloud/cloud-chat-secrets';
import {
  CloudContinuationReceiptConflictError,
  continueCloudChat,
  getOwnedChat,
  resolveEffectiveChatModelDefinitionId,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type { ConversationAcceptedTurn } from './conversation-v2-wire';
import type { CoreAttachmentRef } from '@/lib/agentic-core/types';
import {
  currentChatForTurn,
  turnSessionRebound,
  type TurnSessionRebound,
} from '@/lib/cloud/cloud-worktree-chat-continuation';
import {
  parseCloudAttachmentRefs,
  prepareCloudChatAttachmentsForTurn,
} from '@/lib/cloud/cloud-chat-attachments';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import { parseWorkspaceFileReferences } from '@/lib/cloud/cloud-chat-file-references';
import { reconcileChatCapabilitiesBeforeTurn } from '@/lib/capabilities/capability-defaults-reconcile-service';
import { filledDefaultRefs } from '@/lib/capabilities/capability-run-variant';
import type { PrunedCapability } from '@/lib/capabilities/capability-hot-swap-service';
import { resolveChatOwnerCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import {
  isConversationTextContent,
  textOfConversationContent,
} from './conversation-content';
import {
  adoptCloudChatActorCatalogBrand,
  CloudChatActorInputError,
  resolveCloudChatActorOwnChatProducerContext,
  type CloudChatActor,
  type CloudChatActorServiceOptions,
} from '@/lib/cloud/cloud-chat-actor';
import {
  findCloudChatContainer,
  type CloudChatAccess,
} from '@/lib/cloud/cloud-chat-access';
import {
  findCloudChatTurnAttributionActor,
  recordCloudChatTurnAttribution,
} from '@/lib/cloud/cloud-chat-turn-authors';
import {
  acceptedClientRequest,
  acceptedTurnInEarlierSession,
  postOwnedConversationTurn,
} from '@/lib/cloud/cloud-conversation-service';
import { HistoryReadBudget } from '@/lib/cloud/cloud-history-read-budget';
import { CloudChatSessionChangedError } from '@/lib/cloud/cloud-errors';
import {
  assertChatCommandNotSuperseded,
  ChatSendCommandFencedError,
  settleFencedCommand,
  supersedeChatCommand,
  type FencedCommandLookup,
} from '@/lib/cloud/cloud-chat-command-fence';
import {
  cloudChatAddressContext,
  type CloudHiddenContextItem,
} from '@/lib/cloud/cloud-hidden-context';
import type { CloudTurnSender } from '@/lib/cloud/cloud-agent-sender';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import { SHARED_CHAT_OWNER_SETTINGS_ERROR } from '@/lib/cloud/conversation-route-error';
import type { CoreThinkingUpdate } from '@/lib/cloud/thinking';
import { loggerFor } from '@/lib/logger';
import { recordCloudChatTurnActivity } from '@/lib/product-activity/product-activity-service';
import { recordCloudChatTurnSender } from '@/lib/cloud/cloud-chat-attention';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

const logger = loggerFor('cloud/conversation-turns');

export interface SendCloudConversationTurnForActorInput {
  /** The actor's access to the chat, resolved with its PROMPT capability. */
  readonly access: CloudChatAccess;
  /**
   * Idempotency key: a turn retried with the same id is deduplicated by Core.
   * Owner ids are kept as sent; a recipient's is canonicalized.
   */
  readonly clientRequestId: string;
  readonly content: unknown;
  readonly boundSessionId?: string;
  readonly retryUncertain?: boolean;
  /**
   * The Core session the caller bound this request to. When set, the turn is
   * not sent if capability reconciliation moves the chat to another session.
   */
  readonly expectedCoreSessionId?: string;
  /**
   * Called once the chat's ended session was continued for this turn, before
   * the turn is posted to the replacement; a throw stops the send. Callers
   * that recorded the ended session (`expectedCoreSessionId`) move it here.
   */
  readonly onSessionContinued?: (move: TurnSessionRebound) => Promise<void>;
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly cloudAttachments?: readonly unknown[];
  readonly fileReferences?: readonly unknown[];
  /**
   * Context only the model sees, beside the visible `content`. Server
   * callers alone set it, and only on an owner's turn.
   */
  readonly hiddenContext?: readonly CloudHiddenContextItem[];
  /**
   * The agent that sent this turn for the owner: an MCP connection or a
   * calling cloud chat. Server callers alone derive it, never from input.
   */
  readonly agentSender?: CloudTurnSender;
  /**
   * A scheduled run's step sent this turn (CAN-10104): it runs without the
   * accounts an "All projects" fill added. Server callers alone set it.
   */
  readonly unattended?: boolean;
}

export type SendCloudConversationTurnForActorResult = Awaited<
  ReturnType<typeof postOwnedConversationTurn>
> & {
  readonly capabilityPruned?: PrunedCapability[];
  readonly sessionRebound?: TurnSessionRebound;
};

interface AttributionTarget {
  readonly containerId: number;
  readonly organizationId: number;
}

function assertTurnSettings(
  input: SendCloudConversationTurnForActorInput,
): void {
  if (
    !input.access.actor.isOwner &&
    (input.modelDefinitionId !== undefined ||
      input.thinkingEffort !== undefined ||
      input.fastMode !== undefined ||
      input.cloudAttachments !== undefined ||
      input.fileReferences !== undefined ||
      input.hiddenContext !== undefined ||
      input.agentSender !== undefined ||
      input.unattended !== undefined)
  ) {
    throw new CloudChatActorInputError(400, SHARED_CHAT_OWNER_SETTINGS_ERROR);
  }
  if (!isUuid(input.clientRequestId)) {
    throw new CloudChatActorInputError(400, 'invalid clientRequestId');
  }
}

async function ownerChatAttributionTarget(
  chatExternalId: string,
): Promise<AttributionTarget | null> {
  const container = await findCloudChatContainer(chatExternalId);
  return container
    ? { containerId: container.id, organizationId: container.organizationId }
    : null;
}

/** Refuses a request id another participant's turn is attributed to. */
async function claimAttributionTarget(
  access: CloudChatAccess,
  clientRequestId: string,
): Promise<AttributionTarget | null> {
  const target: AttributionTarget | null = access.actor.isOwner
    ? await ownerChatAttributionTarget(access.chat.chatId)
    : access.actor;
  if (target === null) return null;
  const attributedActorId = await findCloudChatTurnAttributionActor(
    target.containerId,
    target.organizationId,
    canonicalizeUuid(clientRequestId),
  );
  if (attributedActorId !== null && attributedActorId !== access.actor.userId) {
    throw new CloudChatActorInputError(400, 'invalid clientRequestId');
  }
  return target;
}

function assertTurnContent(content: unknown): void {
  if (
    content === undefined ||
    (Array.isArray(content) && content.length === 0) ||
    (isConversationTextContent(content) &&
      textOfConversationContent(content).trim().length === 0)
  ) {
    throw new CloudChatActorInputError(400, 'content is required');
  }
}

/** Core's refusal of a turn on a session that ended (idle timeout and the like). */
function isEndedSessionRefusal(error: unknown): error is CoreApiError {
  return (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'AGENT_SESSION_ALREADY_TERMINAL'
  );
}

/**
 * Continues an ended session in place, as the chat's owner, and reads the chat
 * back on its replacement session. A chat that cannot continue in place
 * answers with Core's original refusal, so callers keep their existing
 * handling of an ended session.
 */
async function continueEndedChat(
  ended: OwnedChat,
  refusal: CoreApiError,
): Promise<OwnedChat> {
  try {
    await continueCloudChat(
      ended.userId,
      ended.chatId,
      ended.coreAgentSessionId,
    );
  } catch (error) {
    if (
      error instanceof CloudContinuationReceiptConflictError ||
      (error instanceof CoreApiError && error.status === 409)
    ) {
      throw refusal;
    }
    throw error;
  }
  const reread = await getOwnedChat(ended.userId, ended.chatId);
  const continued = reread === null ? null : await currentChatForTurn(reread);
  if (continued === null)
    throw new CloudChatActorInputError(404, 'chat not found');
  if (continued.coreAgentSessionId === ended.coreAgentSessionId) throw refusal;
  return continued;
}

/**
 * How much of a session's history a send reads to settle a fenced command
 * (CAN-6880): 100-turn pages, and a deadline.
 */
export const FENCED_COMMAND_READ = { pages: 20, ms: 10_000 } as const;

/** How a stored file is matched to a sent one, by what the stored turn kept. */
type FileFingerprint =
  | { readonly by: 'hash'; readonly key: string }
  | { readonly by: 'details'; readonly key: string }
  | { readonly by: 'count' };

/** A file's name, media type and size, as one comparable key. */
const fileDetails = (name: string, mediaType: string, size: number): string =>
  JSON.stringify([name, mediaType, size]);

/**
 * The files a stored message carries, each by the strongest fingerprint the
 * stored turn kept: its content hash, else its name, media type and size, else
 * only that it is there. A file copied to another session gets a new
 * attachment id but keeps all three.
 */
function storedFileFingerprints(
  additionalContext: readonly unknown[] | undefined,
): FileFingerprint[] {
  return (additionalContext ?? []).flatMap((item): FileFingerprint[] => {
    if (typeof item !== 'object' || item === null) return [];
    const kind: unknown = Reflect.get(item, 'kind');
    if (kind !== 'user-image' && kind !== 'user-file') return [];
    const attachment: unknown = Reflect.get(item, 'attachment');
    if (typeof attachment !== 'object' || attachment === null)
      return [{ by: 'count' }];
    const hash: unknown = Reflect.get(attachment, 'contentSha256');
    if (typeof hash === 'string' && hash.length > 0)
      return [{ by: 'hash', key: hash }];
    const name: unknown = Reflect.get(attachment, 'filename');
    const mediaType: unknown = Reflect.get(attachment, 'mediaType');
    const size: unknown = Reflect.get(attachment, 'size');
    return typeof name === 'string' &&
      typeof mediaType === 'string' &&
      typeof size === 'number'
      ? [{ by: 'details', key: fileDetails(name, mediaType, size) }]
      : [{ by: 'count' }];
  });
}

/**
 * Whether a stored message's files are this send's: as many, and each stored
 * file paired with a different sent file it fits, in whatever order either
 * lists them. A stored turn that kept no fingerprint for a file falls back to
 * the count for it. The pairing is exact, not first-come: a file that fits
 * several sent files never takes the only one another stored file fits.
 */
function sameFiles(
  stored: readonly FileFingerprint[],
  sent: readonly CoreAttachmentRef[],
): boolean {
  if (stored.length !== sent.length) return false;
  const fits = (file: FileFingerprint, ref: CoreAttachmentRef): boolean =>
    file.by === 'hash'
      ? ref.contentSha256 === file.key
      : file.by === 'details'
        ? fileDetails(ref.filename, ref.mediaType, ref.size) === file.key
        : true;
  // The stored file each sent file is paired with, by index.
  const pairedWith = new Map<number, number>();
  // Pairs stored file `at`, moving earlier pairs to free a sent file it fits.
  const pair = (at: number, tried: Set<number>): boolean => {
    const file = stored[at];
    if (file === undefined) return false;
    return sent.some((ref, sentAt) => {
      if (tried.has(sentAt) || !fits(file, ref)) return false;
      tried.add(sentAt);
      const holder = pairedWith.get(sentAt);
      if (holder !== undefined && !pair(holder, tried)) return false;
      pairedWith.set(sentAt, at);
      return true;
    });
  };
  return stored.every((_, at) => pair(at, new Set()));
}

/**
 * Settles the command Core refused as fenced, for this send: supersede runs
 * again, and when a session had accepted the command, the turn it accepted
 * with this send's text and files replays as this send's answer, on the
 * chat's current session as an earlier session's replay is. Other text or
 * other files are a mismatch, refused for good. See `settleFencedCommand`.
 */
async function settleFencedSend(
  chat: OwnedChat,
  commandId: string,
  content: unknown,
  attachments: readonly CoreAttachmentRef[] | undefined,
): Promise<ConversationAcceptedTurn> {
  const readApplied = async (
    sessionId: string,
  ): Promise<FencedCommandLookup<ConversationAcceptedTurn>> => {
    const found = await acceptedClientRequest(
      { ...chat, coreAgentSessionId: sessionId },
      commandId,
      {
        budget: new HistoryReadBudget(
          FENCED_COMMAND_READ.pages,
          Date.now() + FENCED_COMMAND_READ.ms,
        ),
      },
    );
    if (found === null) return { found: 'none' };
    if (
      textOfConversationContent(found.receipt.message.content) !==
        textOfConversationContent(content) ||
      !sameFiles(
        storedFileFingerprints(found.receipt.message.additionalContext),
        attachments ?? [],
      )
    )
      return { found: 'mismatch' };
    return {
      found: 'accepted',
      turn:
        sessionId === chat.coreAgentSessionId
          ? found.receipt
          : {
              ...found.receipt,
              sessionId: chat.coreAgentSessionId,
              acceptedStateVersion: '0',
            },
    };
  };
  return settleFencedCommand(commandId, {
    supersede: () =>
      supersedeChatCommand({
        chatExternalId: chat.chatId,
        accountId: chat.accountId,
        commandId,
      }),
    readApplied,
  });
}

/**
 * Post a turn to a conversation-protocol v2 cloud chat, as its owner or as a
 * shared chat's recipient with PROMPT access. Recipients cannot override the
 * owner's settings, and a recipient's turn rebuilds the owner's bundle as the
 * owner (REG-3015). A turn Core refuses because the chat's session ended is
 * sent again on the chat's continuation, without asking anyone. Refusals
 * throw the conversation service's typed errors or
 * {@link CloudChatActorInputError}.
 */
export async function sendCloudConversationTurnForActor(
  actor: CloudChatActor,
  input: SendCloudConversationTurnForActorInput,
  options: CloudChatActorServiceOptions = {},
): Promise<SendCloudConversationTurnForActorResult> {
  if (actor.user.isAnonymous && input.modelDefinitionId !== undefined) {
    await resolveEffectiveChatModelDefinitionId(
      input.access.chat,
      input.modelDefinitionId,
    );
  }
  assertTurnSettings(input);
  const { user } = actor;
  const { access } = input;
  // Recipient ids are canonicalized because attribution keys are lowercase.
  const clientRequestId = access.actor.isOwner
    ? input.clientRequestId
    : canonicalizeUuid(input.clientRequestId);
  const attributionTarget = await claimAttributionTarget(
    access,
    clientRequestId,
  );
  assertTurnContent(input.content);
  // A superseded send does no more work (CAN-6856). This check saves the
  // work; the one before each Core post, inside `postTurn`, is the fence.
  await assertChatCommandNotSuperseded(access.chat.chatId, clientRequestId);

  // Whether the agent may ask this sender for secrets in this turn.
  const secretRequests = await senderAnswersSecretRequests(actor);

  // Validate the request before continuation can wake a rebuilt sandbox.
  const parsedAttachments = parseCloudAttachmentRefs(input.cloudAttachments);
  parseWorkspaceFileReferences(input.fileReferences);
  const current = await currentChatForTurn(access.chat);
  if (current === null)
    throw new CloudChatActorInputError(404, 'chat not found');
  let chat = current;
  // The bundle is the owner's, so a recipient's turn rebuilds it as the
  // owner, never as the requester, and against the chat's catalog brand,
  // which only the owner may give a chat that has none (REG-3042).
  const capabilityPruned: PrunedCapability[] = [];
  // The chat as last posted to: the session Core answered for.
  let postedChat = chat;
  const postOn = async (
    target: OwnedChat,
    expectedCoreSessionId: string | undefined,
  ): Promise<Awaited<ReturnType<typeof postOwnedConversationTurn>>> => {
    // Attachment refs move onto the session the turn posts to.
    const cloudAttachments =
      parsedAttachments === undefined
        ? undefined
        : await prepareCloudChatAttachmentsForTurn({
            chat: target,
            attachments: parsedAttachments,
            coreBaseUrl: getAgenticCoreConfig().baseUrl,
            signal: options.signal,
          });
    const routingUser =
      target.ownerRoutingUser ?? (access.actor.isOwner ? user : undefined);
    if (routingUser === undefined) {
      throw new Error('Cloud chat owner routing context is unavailable');
    }
    const turnChat = await measureCloudLatency(
      'capability_reconcile',
      {
        chatId: target.chatId,
        agentSessionId: target.coreAgentSessionId,
      },
      async () => {
        if (!access.actor.isOwner)
          return reconcileChatCapabilitiesBeforeTurn(
            target,
            () => resolveChatOwnerCapabilityProducerContext(target),
            {
              onPruned: (pruned) => capabilityPruned.push(...pruned),
              recipientTurn: true,
            },
          );
        const ownerChat = await adoptCloudChatActorCatalogBrand(target, actor);
        return reconcileChatCapabilitiesBeforeTurn(
          ownerChat,
          () => resolveCloudChatActorOwnChatProducerContext(ownerChat, actor),
          {
            onPruned: (pruned) => capabilityPruned.push(...pruned),
            ...(input.unattended === true ? { unattended: true } : {}),
          },
        );
      },
    );
    if (
      expectedCoreSessionId !== undefined &&
      turnChat.coreAgentSessionId !== expectedCoreSessionId
    ) {
      throw new CloudChatSessionChangedError(access.chat.chatId);
    }
    postedChat = turnChat;
    return measureCloudLatency(
      'post_turn',
      {
        chatId: target.chatId,
        agentSessionId: target.coreAgentSessionId,
      },
      () =>
        postOwnedConversationTurn(
          turnChat,
          {
            clientRequestId,
            content: input.content,
            ...(input.retryUncertain === undefined
              ? {}
              : { retryUncertain: input.retryUncertain }),
            ...(input.modelDefinitionId === undefined
              ? {}
              : { modelDefinitionId: input.modelDefinitionId }),
            ...(input.thinkingEffort === undefined
              ? {}
              : { thinkingEffort: input.thinkingEffort }),
            ...(input.fastMode === undefined
              ? {}
              : { fastMode: input.fastMode }),
            ...(cloudAttachments === undefined ? {} : { cloudAttachments }),
            ...(input.fileReferences === undefined
              ? {}
              : { fileReferences: input.fileReferences }),
            hiddenContext: [
              ...(input.hiddenContext ?? []),
              cloudChatAddressContext({
                projectId: turnChat.workspaceId,
                taskId: turnChat.taskId ?? turnChat.chatId,
                chatId: turnChat.chatId,
              }),
            ],
            ...(input.agentSender === undefined
              ? {}
              : { agentSender: input.agentSender }),
          },
          {
            after: options.after,
            ...(options.onEffect === undefined
              ? {}
              : { onEffect: options.onEffect }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.keepChatSettings === true
              ? { keepChatSettings: true }
              : {}),
            ...(secretRequests ? { secretRequests: true } : {}),
            ...(input.unattended === true &&
            filledDefaultRefs(turnChat).length > 0
              ? { holdCapabilityState: true }
              : {}),
            user: routingUser,
          },
        ),
    );
  };
  // A chat that moved on may have accepted this request on a session it left.
  let result =
    chat.continuedFromCoreSessionId == null
      ? null
      : await acceptedTurnInEarlierSession(
          chat,
          clientRequestId,
          input.content,
        );
  const post = async (): Promise<NonNullable<typeof result>> => {
    try {
      return await postOn(chat, input.expectedCoreSessionId);
    } catch (error) {
      if (!isEndedSessionRefusal(error)) throw error;
      // The ended session accepted nothing under this request id (Core
      // replays an accepted id before refusing), so the turn goes to its
      // continuation.
      const ended = postedChat;
      const continued = await continueEndedChat(ended, error);
      await input.onSessionContinued?.({
        fromSessionId: ended.coreAgentSessionId,
        toSessionId: continued.coreAgentSessionId,
      });
      chat = continued;
      return await postOn(
        continued,
        input.expectedCoreSessionId === undefined
          ? undefined
          : continued.coreAgentSessionId,
      );
    }
  };
  if (result === null) {
    try {
      result = await post();
    } catch (error) {
      // Core refused the command as fenced, and the chat holds no fence
      // that will settle it (CAN-6880): this send settles it.
      if (!(error instanceof ChatSendCommandFencedError)) throw error;
      result = await settleFencedSend(
        chat,
        clientRequestId,
        input.content,
        parsedAttachments,
      );
    }
  }
  if (
    access.actor.isOwner &&
    postedChat.coreAgentSessionId === access.chat.coreAgentSessionId
  )
    await recordCloudMemoryTurn(
      actor,
      postedChat,
      {
        clientRequestId,
        retry: input.retryUncertain,
        agentSent: input.agentSender !== undefined,
      },
      result,
    );
  const rebound = await turnSessionRebound(
    access.chat,
    chat,
    input.boundSessionId,
  );
  const sessionRebound = rebound === null ? {} : { sessionRebound: rebound };
  await recordCloudChatTurnSender(
    chat.chatId,
    access.actor.userId,
    new Date(result.message.createdAt),
  );
  await recordCloudChatTurnActivity(
    {
      chatExternalId: chat.chatId,
      coreAgentSessionId: chat.coreAgentSessionId,
      acceptedMessageId: result.message.id,
      replayed: result.replayed,
      senderUserId: access.actor.userId,
      organizationId: chat.workspaceOwnerOrganizationId ?? null,
      actorIsOwner: access.actor.isOwner,
      actorIsGuest: user.isAnonymous,
      client: actor.client,
    },
    { after: options.after },
  );
  if (result.replayed === false && attributionTarget) {
    try {
      await recordCloudChatTurnAttribution(
        attributionTarget.containerId,
        attributionTarget.organizationId,
        clientRequestId,
        access.actor.userId,
      );
    } catch (error) {
      // Core has already accepted the turn. Attribution is display-only, so a
      // persistence failure must not turn that acceptance into a retry.
      logger.warn('cloud chat turn attribution failed', {
        chatExternalId: chat.chatId,
        clientRequestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return capabilityPruned.length === 0
    ? { ...result, ...sessionRebound }
    : { ...result, ...sessionRebound, capabilityPruned };
}
