import type { CoreEventRecord, EventJournal } from '@canopy/core-runtime';
import {
  CORE_CHAT_TURN_FRAME_EVENT,
  type ChatTurnFrame,
  type ChatTurnFrameIngestResult,
  type ChatTurnFrameSink,
} from '@canopy/core-runtime/node/chat/host/turn-frames';
import {
  CanopyJsonValueSchema,
  CanopyWorkspaceScopeSchema,
  type CanopyJsonValue,
} from '@canopy/protocol/canopy-core';

export interface DaemonChatTurnFrameCounts {
  readonly published: number;
  readonly unpublished: number;
}

export interface DaemonChatTurnFrameSink extends ChatTurnFrameSink {
  counts(): DaemonChatTurnFrameCounts;
}

function framePayload(
  frame: ChatTurnFrame,
  sequence: number,
): Readonly<Record<string, CanopyJsonValue>> | null {
  const data = CanopyJsonValueSchema.safeParse(frame.data);
  if (!data.success) return null;
  return {
    sequence,
    data: data.data,
    ...(frame.providerType !== undefined && {
      providerType: frame.providerType,
    }),
    ...(frame.mutationId !== undefined && { mutationId: frame.mutationId }),
    ...(frame.source !== undefined && { source: frame.source }),
    ...(frame.turnUserMessageId !== undefined && {
      turnUserMessageId: frame.turnUserMessageId,
    }),
    ...(frame.botTurnOpeningMessageId !== undefined && {
      botTurnOpeningMessageId: frame.botTurnOpeningMessageId,
    }),
  };
}

export function createDaemonChatTurnFrameSink(options: {
  readonly journal?: EventJournal<CoreEventRecord>;
  readonly now?: () => Date;
}): DaemonChatTurnFrameSink {
  const now = options.now ?? ((): Date => new Date());
  let sequence = 0;
  let published = 0;
  let unpublished = 0;
  const publish = (frame: ChatTurnFrame): boolean => {
    const { journal } = options;
    const payload = framePayload(frame, sequence + 1);
    const scope = CanopyWorkspaceScopeSchema.safeParse({
      workspaceId: frame.projectId,
      worktreeId: frame.worktreeId,
      chatId: frame.chatId,
    });
    if (!journal || !payload || !scope.success) return false;
    sequence += 1;
    journal.append({
      name: CORE_CHAT_TURN_FRAME_EVENT,
      scope: scope.data,
      occurredAt: now().toISOString(),
      payload,
    });
    return true;
  };
  return {
    ingestProviderEventWithResult: (frame) => {
      const sent = publish(frame);
      if (sent) published += 1;
      else unpublished += 1;
      const result: ChatTurnFrameIngestResult = {
        outcome: 'not_ingested',
        reason: 'chat_state_not_composed',
        published: sent,
      };
      return Promise.resolve(result);
    },
    counts: () => ({ published, unpublished }),
  };
}
