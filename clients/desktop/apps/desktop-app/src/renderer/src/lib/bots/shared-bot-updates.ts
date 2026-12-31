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

/**
 * A shared Bot's copy and its share's newer versions (CAN-9529), over the
 * renderer relay: `core.bots.sharedUpdates.check` and `.review` under
 * `core.bots.sharedUpdates.read`, and Not now, `.dismiss`, and Update,
 * `.apply` (S7b), under `core.bots.sharedUpdates.write`. Each rejects when the relay or main
 * refuses, or answers a shape this window does not know.
 */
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

/** One copy's update state, or every copy's when `botId` is omitted. */
export function checkSharedBotUpdates(
  botId?: string,
): Promise<BotSharedUpdatesCheckResult> {
  return request(
    'core.bots.sharedUpdates.check',
    botId === undefined ? {} : { botId },
    BotSharedUpdatesCheckResultSchema,
  );
}

/** What an update would change on the copy; reads only. */
export function reviewSharedBotUpdate(
  botId: string,
): Promise<BotSharedUpdateReviewResult> {
  return request(
    'core.bots.sharedUpdates.review',
    { botId },
    BotSharedUpdateReviewResultSchema,
  );
}

/** Not now: false when main saved nothing (a newer version, or the copy changed). */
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

/** Update: write the version Review showed to the copy (S7b). */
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
