import { z } from 'zod';

import { CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT } from '../canopy-core/core/catalog/capability-setup';

export const RemoteSuggestedBotsRequestSchema = z.strictObject({
  organizationId: z.string().min(1).max(128),
  expectedAccountId: z.string().min(1).max(256),
});
export type RemoteSuggestedBotsRequest = z.output<
  typeof RemoteSuggestedBotsRequestSchema
>;

export const RemoteSuggestedBotsReplySchema = z.object({
  bots: z
    .array(
      z.object({ botId: z.string().uuid(), name: z.string().min(1).max(200) }),
    )
    .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT),
});
export type RemoteSuggestedBotsReply = z.output<
  typeof RemoteSuggestedBotsReplySchema
>;
