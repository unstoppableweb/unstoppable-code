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

export interface CloudAnswer {
  readonly id: string;
  readonly model?: CloudCoreModelRef;
  readonly usage?: CloudCoreUsage;
  readonly cost: CloudCoreCost;
  readonly sourceKey?: string;
}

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

export function createAnswerRecorder(sinks: {
  model(chatId: string, modelId: string): void;
  usage(chatId: string, turn: CloudTurnUsage): void;
  compacted(chatId: string, contextTokens: number): void;
  answered(chatId: string): void;
}): {
  answer(chatId: string, answer: CloudAnswer): boolean;
  restFinish(chatId: string, answer: CloudAnswer): boolean;
  compactionRead(chatId: string, read: CloudChatCompactionRead): void;
} {
  const answered = new Set<string>();
  const lastCompaction = new Map<string, number | undefined>();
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
      if (read.first || !known || answeredSince) return;
      if (tokens !== undefined && tokens !== previous)
        sinks.compacted(chatId, tokens);
    },
  };
  return recorder;
}
