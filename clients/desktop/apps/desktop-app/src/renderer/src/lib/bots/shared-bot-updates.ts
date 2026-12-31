import type { z } from 'zod';
import {
  BotSharedUpdateApplyResultSchema,
  BotSharedUpdateDismissResultSchema,
  BotSharedUpdateReviewResultSchema,
  BotSharedUpdatesCheckResultSchema,
  type BotSharedUpdateApplyResult,
  type BotSharedUpdateReviewResult,
  type BotSharedUpdatesCheckResult,
} from '@canopy/protocol/canopy-core';

async function request<Schema extends z.ZodType>(
  method: string,
  params: Record<string, unknown>,
  schema: Schema,
): Promise<z.output<Schema>> {
  const relay = window.canopyCore;
  if (!relay) throw new Error('Shared Bot updates are not available here.');
  const reply = await relay.invoke({ kind: 'request', method, params });
  if (!reply.ok) throw new Error(reply.error.message);
  return schema.parse(reply.value);
}

export function checkSharedBotUpdates(
  botId?: string,
): Promise<BotSharedUpdatesCheckResult> {
  return request(
    'core.bots.sharedUpdates.check',
    botId === undefined ? {} : { botId },
    BotSharedUpdatesCheckResultSchema,
  );
}

export function reviewSharedBotUpdate(
  botId: string,
): Promise<BotSharedUpdateReviewResult> {
  return request(
    'core.bots.sharedUpdates.review',
    { botId },
    BotSharedUpdateReviewResultSchema,
  );
}

export async function dismissSharedBotUpdate(
  botId: string,
  contentHash: string,
): Promise<boolean> {
  const result = await request(
    'core.bots.sharedUpdates.dismiss',
    { botId, contentHash },
    BotSharedUpdateDismissResultSchema,
  );
  return result.dismissed;
}

export function applySharedBotUpdate(
  botId: string,
  expectedLatestContentHash: string,
): Promise<BotSharedUpdateApplyResult> {
  return request(
    'core.bots.sharedUpdates.apply',
    { botId, expectedLatestContentHash },
    BotSharedUpdateApplyResultSchema,
  );
}
