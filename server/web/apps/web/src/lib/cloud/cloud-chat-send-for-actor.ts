import { recordCloudMemoryTurn } from '@/lib/memory-sync/cloud-trusted-admission';
import type { RemoteControlTurnTimerAutoRoutedModel } from '@canopy/protocol/remote-control/shell';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import type { CoreUserContextItem } from '@/lib/agentic-core/types';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { reconcileChatCapabilitiesBeforeTurn } from '@/lib/capabilities/capability-defaults-reconcile-service';
import { filledDefaultRefs } from '@/lib/capabilities/capability-run-variant';
import type { PrunedCapability } from '@/lib/capabilities/capability-hot-swap-service';
import { resolveCloudAutoModel } from '@/lib/cloud/auto-model-routing';
import {
  adoptCloudChatActorCatalogBrand,
  CloudChatActorInputError,
  resolveCloudChatActorOwnChatProducerContext,
  runCloudChatAfterResponse,
  type CloudChatActor,
  type CloudChatActorServiceOptions,
} from '@/lib/cloud/cloud-chat-actor';
import { currentChatForTurn } from '@/lib/cloud/cloud-worktree-chat-continuation';
import { acceptedMessageInEarlierSession } from '@/lib/cloud/cloud-chat-earlier-sessions';
import {
  parseCloudAttachmentRefs,
  parseAdditionalContextItems,
  prepareCloudChatAttachmentsForTurn,
} from '@/lib/cloud/cloud-chat-attachments';
import { parseWorkspaceFileReferences } from '@/lib/cloud/cloud-chat-file-references';
import { measureCloudLatency } from '@/lib/cloud/cloud-latency';
import {
  assertCloudModelSelectableForUser,
  nameChatFromFirstMessage,
  postTurn,
  prepareChatModelLibraryForTurn,
  resolveEffectiveChatModelDefinitionId,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { adoptCloudChatAttachments } from '@/lib/cloud/cloud-workspace-files';
import type { CoreThinkingUpdate } from '@/lib/cloud/thinking';
import {
  assertCoreModelAllowedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { recordCloudChatTurnActivity } from '@/lib/product-activity/product-activity-service';
import { recordCloudChatTurnSender } from '@/lib/cloud/cloud-chat-attention';
import { CloudChatSessionChangedError } from './cloud-errors';
import {
  cloudChatAddressContext,
  type CloudHiddenContextItem,
} from './cloud-hidden-context';
import {
  coreHiddenContextItems,
  coreTurnSender,
} from './cloud-hidden-context-placement';
import type { CloudTurnSender } from './cloud-agent-sender';
import { isUuid } from '@/lib/uuid';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';

export interface SendCloudChatMessageForActorInput {
  /** The actor's own chat, already resolved through its ownership check. */
  readonly chat: OwnedChat;
  readonly text: string;
  /**
   * Idempotency key: a send retried with the same id replays the turn Core
   * already accepted. Required for an Auto chat.
   */
  readonly clientRequestId?: string;
  /** The caller believes this send may already have been accepted. */
  readonly replayHint?: boolean;
  /** Refuse dispatch if preparation replaces the request’s pinned Core session. */
  readonly expectedCoreSessionId?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly cloudAttachments?: unknown;
  readonly fileReferences?: unknown;
  /** Context only the model sees, beside `text`; server callers alone set it. */
  readonly hiddenContext?: readonly CloudHiddenContextItem[];
  /** The agent that sent this turn; server callers alone derive it. */
  readonly agentSender?: CloudTurnSender;
  /** A scheduled run's step sent this turn (CAN-10104); server callers only. */
  readonly unattended?: boolean;
}

export type SendCloudChatMessageForActorResult = Awaited<
  ReturnType<typeof postTurn>
> & {
  readonly coreAgentSessionId: string;
  readonly modelDefinitionId: string | null;
  readonly modelSelectionMode: 'auto' | 'manual';
  readonly modelRoutingNotice?: string;
  readonly autoRouting?: RemoteControlTurnTimerAutoRoutedModel;
  readonly capabilityPruned?: PrunedCapability[];
};

function parseAdditionalContext(
  chat: OwnedChat,
  input: Pick<
    SendCloudChatMessageForActorInput,
    'cloudAttachments' | 'fileReferences'
  >,
): CoreUserContextItem[] | undefined {
  const attachments = parseAdditionalContextItems(input.cloudAttachments, {
    coreBaseUrl: getAgenticCoreConfig().baseUrl,
    accountId: chat.accountId,
    sessionId: chat.coreAgentSessionId,
  });
  const references = parseWorkspaceFileReferences(input.fileReferences);
  return attachments === undefined && references === undefined
    ? undefined
    : [...(attachments ?? []), ...(references ?? [])];
}

function assertSendInput(input: SendCloudChatMessageForActorInput): void {
  const { chat, clientRequestId } = input;
  if (input.text.trim().length === 0) {
    throw new CloudChatActorInputError(400, 'text is required');
  }
  if (clientRequestId !== undefined && !isUuid(clientRequestId)) {
    throw new CloudChatActorInputError(400, 'invalid clientRequestId');
  }
  if (chat.modelSelectionMode === 'auto' && clientRequestId === undefined) {
    throw new CloudChatActorInputError(
      400,
      'clientRequestId is required for Auto',
    );
  }
  const attachmentSubmissionRequested =
    input.cloudAttachments !== undefined &&
    (!Array.isArray(input.cloudAttachments) ||
      input.cloudAttachments.length > 0);
  if (
    attachmentSubmissionRequested &&
    CLOUD_CHAT_CAPABILITIES.chatAttachments !== true
  ) {
    throw new CloudChatActorInputError(404, 'not found');
  }
}

interface AutoTurnRouting {
  readonly modelDefinitionId: string;
  readonly modelSelectionMode: 'auto' | 'manual';
  readonly autoRoutedModel: RemoteControlTurnTimerAutoRoutedModel;
  readonly modelRoutingNotice?: string;
}

async function routeAutoTurn(
  actor: CloudChatActor,
  input: SendCloudChatMessageForActorInput & {
    readonly clientRequestId: string;
  },
  policyOwner: Awaited<ReturnType<typeof resolvePolicyOwner>>,
): Promise<AutoTurnRouting> {
  const { chat, thinkingLevel, fastMode } = input;
  const cloudAttachments = Array.isArray(input.cloudAttachments)
    ? input.cloudAttachments
    : [];
  const imageCount = cloudAttachments.filter(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      'mimeType' in item &&
      typeof item.mimeType === 'string' &&
      item.mimeType.startsWith('image/'),
  ).length;
  const fileReferenceCount = Array.isArray(input.fileReferences)
    ? input.fileReferences.length
    : 0;
  const resolution = await resolveCloudAutoModel({
    user: actor.user,
    chat,
    policyOwner,
    prompt: input.text,
    requestId: input.clientRequestId,
    thinkingLevel:
      thinkingLevel === undefined ? chat.thinkingLevel : thinkingLevel,
    fast: fastMode ?? chat.fastMode ?? false,
    attachmentCounts: {
      files: cloudAttachments.length + fileReferenceCount,
      images: imageCount,
      documents: cloudAttachments.length - imageCount,
    },
  });
  const notice =
    resolution.fallbackReason === undefined
      ? undefined
      : resolution.fallbackReason === 'policy_blocked'
        ? `Model routing is unavailable for this account, so this chat is now using ${resolution.modelLabel}.`
        : `Model routing couldn’t choose a model, so this message used ${resolution.modelLabel}.`;
  return {
    modelDefinitionId: resolution.modelId,
    modelSelectionMode: resolution.modelSelectionMode ?? 'auto',
    autoRoutedModel: {
      autoRoutedModel: resolution.modelId,
      autoRoutedModelLabel: resolution.modelLabel,
    },
    ...(notice === undefined ? {} : { modelRoutingNotice: notice }),
  };
}

/**
 * Post a turn to a conversation-protocol v1 cloud chat the actor owns:
 * capability reconcile, Auto routing, model policy, attachments, activity
 * recording, and first-message naming. Refusals throw the cloud service's
 * typed errors, the attachment and file-reference parse errors, or
 * {@link CloudChatActorInputError}.
 */
export async function sendCloudChatMessageForActor(
  actor: CloudChatActor,
  requested: SendCloudChatMessageForActorInput,
  options: CloudChatActorServiceOptions = {},
): Promise<SendCloudChatMessageForActorResult> {
  if (actor.user.isAnonymous && requested.modelDefinitionId !== undefined) {
    await resolveEffectiveChatModelDefinitionId(
      requested.chat,
      requested.modelDefinitionId,
    );
  }
  // An Auto chat whose owner lost model library access narrows to manual
  // before the turn is admitted (CAN-4028).
  const input = {
    ...requested,
    chat: await prepareChatModelLibraryForTurn(requested.chat),
  };
  assertSendInput(input);
  const { user } = actor;
  // Validate the request before continuation can wake a rebuilt sandbox.
  parseCloudAttachmentRefs(input.cloudAttachments);
  parseWorkspaceFileReferences(input.fileReferences);
  const chat = await currentChatForTurn(input.chat);
  if (chat === null) throw new CloudChatActorInputError(404, 'chat not found');
  const { text, clientRequestId, thinkingLevel, fastMode } = input;
  // A chat that moved on may have accepted this request on a session it left.
  const earlier =
    clientRequestId === undefined || chat.continuedFromCoreSessionId == null
      ? null
      : await acceptedMessageInEarlierSession(chat, clientRequestId, text);
  if (earlier !== null) {
    // As for an older turn's replay: the chat's own cursor and settings, so
    // a turn of the left session never drags them back.
    return {
      message: earlier,
      replayed: true,
      ...(chat.streamAfter ? { streamAfter: chat.streamAfter } : {}),
      coreAgentSessionId: chat.coreAgentSessionId,
      modelDefinitionId: chat.modelDefinitionId ?? null,
      modelSelectionMode:
        chat.modelSelectionMode === 'auto' ? 'auto' : 'manual',
    };
  }
  const cloudAttachments = await prepareCloudChatAttachmentsForTurn({
    chat,
    attachments: input.cloudAttachments,
    coreBaseUrl: getAgenticCoreConfig().baseUrl,
    signal: options.signal,
  });
  const additionalContext = parseAdditionalContext(chat, {
    ...input,
    cloudAttachments,
  });
  const attribution = coreTurnSender(input.agentSender, {
    projectId: chat.workspaceId,
    acceptedInputId: clientRequestId ?? '',
  });
  const hiddenContext = coreHiddenContextItems([
    ...attribution.hiddenContext,
    ...(input.hiddenContext ?? []),
    cloudChatAddressContext({
      projectId: chat.workspaceId,
      taskId: chat.taskId ?? chat.chatId,
      chatId: chat.chatId,
    }),
  ]);
  const turnContext =
    hiddenContext.length === 0
      ? additionalContext
      : [...(additionalContext ?? []), ...hiddenContext];

  const workOwner = verifiedWorkOwnerForWorkspace(
    chat.workspaceOwnerOrganization,
  );
  const policyOwner = await resolvePolicyOwner(user, workOwner);
  // Workspace default changes and newly connected MCP servers reach this
  // chat's bundle here, staged so they ride this very turn (REG-3015), and
  // ahead of Auto routing so a refused turn records no routing decision.
  // What the reconcile took out for good (REG-3042) rides the response so
  // the client says so once. Only the owner sends here, so a chat without a
  // catalog brand takes the actor's first.
  const capabilityPruned: PrunedCapability[] = [];
  const turnChat = await measureCloudLatency(
    'capability_reconcile',
    { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
    async () => {
      const ownerChat = await adoptCloudChatActorCatalogBrand(chat, actor);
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
    input.expectedCoreSessionId !== undefined &&
    turnChat.coreAgentSessionId !== input.expectedCoreSessionId
  ) {
    throw new CloudChatSessionChangedError(chat.chatId);
  }
  const autoRouting =
    chat.modelSelectionMode === 'auto' && clientRequestId !== undefined
      ? await routeAutoTurn(
          actor,
          { ...input, chat, clientRequestId },
          policyOwner,
        )
      : undefined;
  const requestedModelDefinitionId =
    autoRouting?.modelDefinitionId ?? input.modelDefinitionId;
  let authoritativeModelDefinitionId: string | undefined;
  const resolveModelDefinitionId = async (
    acceptedModelDefinitionId?: string,
  ): Promise<string | undefined> => {
    // A replay re-posts the model Core already ran this request on. Today's
    // selection or policy could only refuse it or change Core's fingerprint.
    if (acceptedModelDefinitionId !== undefined) {
      authoritativeModelDefinitionId = acceptedModelDefinitionId;
      return acceptedModelDefinitionId;
    }
    const resolved = await resolveEffectiveChatModelDefinitionId(
      chat,
      requestedModelDefinitionId,
    );
    if (
      requestedModelDefinitionId === undefined ||
      resolved !== requestedModelDefinitionId
    ) {
      await assertCoreModelAllowedForUser(
        user.id,
        resolved,
        policyOwner,
        workOwner,
      );
    } else {
      await assertCloudModelSelectableForUser(
        user.id,
        requestedModelDefinitionId,
        policyOwner,
        workOwner,
      );
    }
    authoritativeModelDefinitionId = resolved;
    return resolved;
  };
  const result = await measureCloudLatency(
    'post_turn',
    { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
    () =>
      postTurn(
        turnChat,
        {
          text,
          clientRequestId,
          ...(input.replayHint === true ? { replayHint: true } : {}),
          thinkingLevel,
          fastMode,
          ...(turnContext === undefined
            ? {}
            : { additionalContext: turnContext }),
          ...(attribution.sender === undefined
            ? {}
            : { sender: attribution.sender }),
        },
        {
          resolveModelDefinitionId,
          after: options.after,
          ...(options.onEffect === undefined
            ? {}
            : { onEffect: options.onEffect }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.keepChatSettings === true
            ? { keepChatSettings: true }
            : {}),
          ...(input.unattended === true &&
          filledDefaultRefs(turnChat).length > 0
            ? { holdCapabilityState: true }
            : {}),
        },
      ),
  );
  if (turnChat.coreAgentSessionId === chat.coreAgentSessionId)
    await recordCloudMemoryTurn(
      actor,
      turnChat,
      {
        clientRequestId,
        retry: input.replayHint,
        agentSent: input.agentSender !== undefined,
      },
      result,
    );
  await recordCloudChatTurnSender(
    chat.chatId,
    user.id,
    new Date(result.message.createdAtMs),
  );
  await recordCloudChatTurnActivity(
    {
      chatExternalId: chat.chatId,
      coreAgentSessionId: chat.coreAgentSessionId,
      acceptedMessageId: result.message.id,
      replayed: result.replayed,
      senderUserId: user.id,
      organizationId: chat.workspaceOwnerOrganizationId ?? null,
      actorIsOwner: true,
      actorIsGuest: user.isAnonymous,
      client: actor.client,
    },
    { after: options.after },
  );
  if (additionalContext !== undefined && additionalContext.length > 0) {
    const attachmentIds = additionalContext.flatMap((item) =>
      item.kind === 'workspace-file' ? [] : [item.attachment.attachmentId],
    );
    if (attachmentIds.length > 0)
      await runCloudChatAfterResponse(options.after, () =>
        adoptCloudChatAttachments({ chat, attachmentIds }),
      );
  }
  // Cosmetic naming must not hold the accepted cursor behind a database
  // round trip; authoritative titles arrive with the next workspace snapshot.
  if (chat.title == null && (!result.replayed || !chat.titleGeneration)) {
    await runCloudChatAfterResponse(options.after, () =>
      nameChatFromFirstMessage(chat, text),
    );
  }
  // Keep accepted capability state and its version together, and reconcile
  // both halves of Auto's persisted selection state on every send and replay.
  return {
    ...result,
    coreAgentSessionId: chat.coreAgentSessionId,
    modelDefinitionId: authoritativeModelDefinitionId ?? null,
    modelSelectionMode:
      autoRouting?.modelSelectionMode ??
      (chat.modelSelectionMode === 'auto' ? 'auto' : 'manual'),
    ...(autoRouting?.modelRoutingNotice === undefined
      ? {}
      : { modelRoutingNotice: autoRouting.modelRoutingNotice }),
    // Per-turn attribution for the model routing chip, only when the turn
    // actually runs on the model Auto picked.
    ...(autoRouting !== undefined &&
    autoRouting.modelDefinitionId === authoritativeModelDefinitionId
      ? { autoRouting: autoRouting.autoRoutedModel }
      : {}),
    ...(capabilityPruned.length === 0 ? {} : { capabilityPruned }),
  };
}
