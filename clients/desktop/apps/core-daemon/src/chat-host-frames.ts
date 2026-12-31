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

/** What the daemon's frame sink has done so far; closed counts only. */
export interface DaemonChatTurnFrameCounts {
  /** Frames published live on `core.events`. */
  readonly published: number;
  /** Frames the sink could not publish: no journal, or a non-JSON frame. */
  readonly unpublished: number;
}

export interface DaemonChatTurnFrameSink extends ChatTurnFrameSink {
  counts(): DaemonChatTurnFrameCounts;
}

/** The frame's portable members as an event payload; null when not JSON. */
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

/**
 * The daemon chat host's turn frame sink (CAN-6995). Each frame goes out live
 * as `core.chat.turn.frame` on the daemon's one `core.events` journal, in the
 * order the sink receives them. Durable ingest needs the chat state store,
 * which the daemon does not compose yet (CAN-9199 S6b-4b), so every frame is
 * answered `not_ingested` with `chat_state_not_composed` and whether it was
 * published; no frame is dropped without that answer.
 */
export function createDaemonChatTurnFrameSink(options: {
  /** The daemon's `core.events` journal; without it nothing is published. */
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
      // Synchronous up to the append, so frames publish in call order.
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
