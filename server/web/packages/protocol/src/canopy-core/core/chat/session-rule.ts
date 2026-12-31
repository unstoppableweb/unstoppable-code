import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import { CoreApprovalStoredRuleSchema } from '../approval/rules';
import { CoreChatScopeSchema } from './scope';

const chatId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);

export const CoreChatSessionRuleAddParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId,
  rule: CoreApprovalStoredRuleSchema.extend({
    id: z.string().min(1).max(120),
    origin: z.literal('prompt'),
  }),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});

export const CoreChatSessionRuleAddResultSchema = z.strictObject({
  saved: z.literal(true),
});
