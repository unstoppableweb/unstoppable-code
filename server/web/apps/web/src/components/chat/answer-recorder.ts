import type {
  CloudChatCompactionRead,
  CloudChatMeter,
} from '@canopy/app-state/core-cowork';
import type { CloudTurnUsage } from '@/lib/canopy-client/cloud-canopy-client';
import {
  classifyCost,
  type CloudCoreCost,
  type CloudCoreModelRef,
  type CloudCoreUsage,
} from '@/lib/cloud/core-wire';

/** A finished answer's meter, from REST's message.finish or the web core. */
export interface CloudAnswer {
  readonly id: string;
  readonly model?: CloudCoreModelRef;
  readonly usage?: CloudCoreUsage;
  readonly cost: CloudCoreCost;
  readonly sourceKey?: string;
}

/** A web core meter read as REST's parseCoreMessage reads the same answer. */
export function answerOfMeter({
  messageId,
  meter,
}: CloudChatMeter): CloudAnswer {
  const model = meter.model;
  return {
    id: messageId,
    ...(model === undefined
      ? {}
      : {
          model: {
            id: model.id,
            ...(model.name === undefined ? {} : { label: model.name }),
            ...(model.contextWindow === undefined
              ? {}
              : { contextWindow: model.contextWindow }),
          },
        }),
    ...(meter.usage === undefined ? {} : { usage: meter.usage }),
    cost: classifyCost(
      'ASSISTANT',
      meter.costUsd,
      meter.incurredCostUsd,
      undefined,
    ),
    ...(meter.sourceKey === undefined ? {} : { sourceKey: meter.sourceKey }),
  };
}

/**
 * Records each answer's model and usage once, whichever of REST's
 * message.finish and the chat's web core thread reports it first, and the
 * web core's compactions without undoing an answer's usage (CAN-6509).
 */
export function createAnswerRecorder(sinks: {
  model(chatId: string, modelId: string): void;
  usage(chatId: string, turn: CloudTurnUsage): void;
  compacted(chatId: string, contextTokens: number): void;
  /** A newly recorded answer, for its reactions (the Files source refresh). */
  answered(chatId: string): void;
}): {
  /** Records `answer`; false when it was recorded already. */
  answer(chatId: string, answer: CloudAnswer): boolean;
  /** REST's message.finish: `answer`, and its context size even when deduped. */
  restFinish(chatId: string, answer: CloudAnswer): boolean;
  /** One read of the chat's newest transcript page by its thread. */
  compactionRead(chatId: string, read: CloudChatCompactionRead): void;
} {
  const answered = new Set<string>();
  /** Each chat's compaction at its thread's previous read. */
  const lastCompaction = new Map<string, number | undefined>();
  /** Chats with an answer's usage recorded since that read. */
  const usageSinceRead = new Set<string>();
  const recorder: ReturnType<typeof createAnswerRecorder> = {
    answer(chatId, answer) {
      if (answered.has(answer.id)) return false;
      answered.add(answer.id);
      sinks.answered(chatId);
      if (answer.model !== undefined) sinks.model(chatId, answer.model.id);
      if (
        answer.usage !== undefined ||
        answer.cost.kind === 'billable' ||
        answer.cost.kind === 'zero'
      ) {
        usageSinceRead.add(chatId);
        sinks.usage(chatId, {
          ...(answer.sourceKey === undefined
            ? {}
            : { sourceKey: answer.sourceKey }),
          ...(answer.usage === undefined ? {} : { usage: answer.usage }),
          ...(answer.cost.kind === 'billable'
            ? { costUsd: Number(answer.cost.costUsd) }
            : answer.cost.kind === 'zero'
              ? { costUsd: 0 }
              : {}),
          ...(answer.model === undefined ? {} : { model: answer.model }),
        });
      }
      return true;
    },
    restFinish(chatId, answer) {
      if (recorder.answer(chatId, answer)) return true;
      // REST's own compaction frame for this turn may have landed after the
      // web core recorded the answer; REST's finish sets context last, as
      // before the recorder was shared.
      const tokens = answer.usage?.contextTokens;
      if (tokens !== undefined) sinks.compacted(chatId, tokens);
      return false;
    },
    compactionRead(chatId, read) {
      const tokens = read.latestCompaction?.tokensAfter;
      const known = lastCompaction.has(chatId);
      const previous = lastCompaction.get(chatId);
      const answeredSince = usageSinceRead.has(chatId);
      lastCompaction.set(chatId, tokens);
      usageSinceRead.delete(chatId);
      // A first read may report a compaction long past; an answer since the
      // previous read already measured the compacted context.
      if (read.first || !known || answeredSince) return;
      if (tokens !== undefined && tokens !== previous)
        sinks.compacted(chatId, tokens);
    },
  };
  return recorder;
}
