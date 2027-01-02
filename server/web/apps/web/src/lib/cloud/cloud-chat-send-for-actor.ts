import { isMessageRequestConflict } from '@/lib/agentic-core/core-facade';
import { recordCloudMemoryTurn } from '@/lib/memory-sync/cloud-trusted-admission';
import { getAgenticCoreConfig } from '@/lib/agentic-core/config';
import type { CoreUserContextItem } from '@/lib/agentic-core/types';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import { reconcileChatCapabilitiesBeforeTurn } from '@/lib/capabilities/capability-defaults-reconcile-service';
import { filledDefaultRefs } from '@/lib/capabilities/capability-run-variant';
import type { PrunedCapability } from '@/lib/capabilities/capability-hot-swap-service';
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
  resolveEffectiveChatModelDefinitionId,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import { adoptCloudChatAttachments } from '@/lib/cloud/cloud-workspace-files';
import {
  autoPickModelDefinitionId,
  savedAutoPick,
} from '@/lib/cloud/saved-auto-model';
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
  readonly chat: OwnedChat;
  readonly text: string;
  readonly clientRequestId?: string;
  readonly replayHint?: boolean;
  readonly expectedCoreSessionId?: string;
  readonly modelDefinitionId?: string;
  readonly thinkingLevel?: CoreThinkingUpdate;
  readonly fastMode?: boolean;
  readonly cloudAttachments?: unknown;
  readonly fileReferences?: unknown;
  readonly hiddenContext?: readonly CloudHiddenContextItem[];
  readonly agentSender?: CloudTurnSender;
  readonly unattended?: boolean;
}

export type SendCloudChatMessageForActorResult = Awaited<
  ReturnType<typeof postTurn>
> & {
  readonly coreAgentSessionId: string;
  readonly modelDefinitionId: string | null;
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
  const { clientRequestId } = input;
  if (input.text.trim().length === 0) {
    throw new CloudChatActorInputError(400, 'text is required');
  }
  if (clientRequestId !== undefined && !isUuid(clientRequestId)) {
    throw new CloudChatActorInputError(400, 'invalid clientRequestId');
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

export async function sendCloudChatMessageForActor(
  actor: CloudChatActor,
  input: SendCloudChatMessageForActorInput,
  options: CloudChatActorServiceOptions = {},
): Promise<SendCloudChatMessageForActorResult> {
  if (actor.user.isAnonymous && input.modelDefinitionId !== undefined) {
    await resolveEffectiveChatModelDefinitionId(
      input.chat,
      input.modelDefinitionId,
    );
  }
  await assertCloudWorkOwner(
    input.chat.userId,
    input.chat.workspaceOwnerOrganization ?? null,
  );
  assertSendInput(input);
  const { user } = actor;
  parseCloudAttachmentRefs(input.cloudAttachments);
  parseWorkspaceFileReferences(input.fileReferences);
  const chat = await currentChatForTurn(input.chat);
  if (chat === null) throw new CloudChatActorInputError(404, 'chat not found');
  const { text, clientRequestId, thinkingLevel, fastMode } = input;
  const earlier =
    clientRequestId === undefined || chat.continuedFromCoreSessionId == null
      ? null
      : await acceptedMessageInEarlierSession(chat, clientRequestId, text);
  if (earlier !== null) {
    return {
      message: earlier,
      replayed: true,
      ...(chat.streamAfter ? { streamAfter: chat.streamAfter } : {}),
      coreAgentSessionId: chat.coreAgentSessionId,
      modelDefinitionId: chat.modelDefinitionId ?? null,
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
  const readAutoPick = async (): ReturnType<typeof savedAutoPick> =>
    clientRequestId === undefined
      ? undefined
      : savedAutoPick(chat, {
          clientRequestId,
          prompt: text,
          cloudAttachments: input.cloudAttachments,
          fileReferences: input.fileReferences,
        });
  const [policyOwner, autoPick] = await Promise.all([
    resolvePolicyOwner(user, workOwner),
    readAutoPick(),
  ]);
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
  let authoritativeModelDefinitionId: string | undefined;
  let replayedAutoPick = false;
  let triedAutoPick = false;
  const checkedModelDefinitionId = async (
    requestedModelDefinitionId: string | undefined,
    chosenForMessage: boolean,
  ): Promise<string | undefined> => {
    const resolved = await resolveEffectiveChatModelDefinitionId(
      chat,
      requestedModelDefinitionId,
    );
    if (
      !chosenForMessage ||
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
    return resolved;
  };
  const resolveModelDefinitionId = async (
    acceptedModelDefinitionId?: string,
  ): Promise<string | undefined> => {
    if (acceptedModelDefinitionId !== undefined) {
      authoritativeModelDefinitionId = acceptedModelDefinitionId;
      replayedAutoPick = autoPick !== undefined;
      return acceptedModelDefinitionId;
    }
    authoritativeModelDefinitionId = await checkedModelDefinitionId(
      autoPick === undefined
        ? input.modelDefinitionId
        : (chat.modelDefinitionId ?? undefined),
      autoPick === undefined,
    );
    return authoritativeModelDefinitionId;
  };
  const post = (pick: typeof autoPick): ReturnType<typeof postTurn> =>
    postTurn(
      turnChat,
      {
        text,
        clientRequestId,
        ...(input.replayHint === true || autoPick !== undefined
          ? { replayHint: true }
          : {}),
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
        ...(autoPick === undefined
          ? {}
          : {
              recoverAcceptedModelDefinitionId: async () => {
                if (pick === undefined) return undefined;
                const picked = await autoPickModelDefinitionId(chat, pick);
                if (picked === undefined) return undefined;
                triedAutoPick = true;
                return checkedModelDefinitionId(picked, true);
              },
            }),
        after: options.after,
        ...(options.onEffect === undefined
          ? {}
          : { onEffect: options.onEffect }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.keepChatSettings === true
          ? { keepChatSettings: true }
          : {}),
        ...(input.unattended === true && filledDefaultRefs(turnChat).length > 0
          ? { holdCapabilityState: true }
          : {}),
      },
    );
  const result = await measureCloudLatency(
    'post_turn',
    { chatId: chat.chatId, agentSessionId: chat.coreAgentSessionId },
    async () => {
      try {
        return await post(autoPick);
      } catch (error) {
        if (autoPick === undefined || !isMessageRequestConflict(error))
          throw error;
        return post(triedAutoPick ? undefined : await readAutoPick());
      }
    },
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
  if (chat.title == null && (!result.replayed || !chat.titleGeneration)) {
    await runCloudChatAfterResponse(options.after, () =>
      nameChatFromFirstMessage(chat, text),
    );
  }
  return {
    ...result,
    coreAgentSessionId: chat.coreAgentSessionId,
    modelDefinitionId:
      (replayedAutoPick
        ? chat.modelDefinitionId
        : authoritativeModelDefinitionId) ?? null,
    ...(capabilityPruned.length === 0 ? {} : { capabilityPruned }),
  };
}
