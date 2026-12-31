import { z } from 'zod';

import { approvalSafetyDeniedInfoSchema } from '../../approval-safety';
import { CanopyRequestMetadataSchema } from '../../common';
import { CORE_APPROVAL_PENDING_TEXT_MAX } from '../approval/pending-operations';
import { CoreChatScopeSchema } from './scope';

const chatId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^:]+$/);
const messageId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^:]+$/);
const approvalMode = z.enum(['ask', 'auto', 'full-access']);
const titles = z
  .array(z.string().min(1).max(CORE_APPROVAL_PENDING_TEXT_MAX))
  .max(256);

export const CoreChatApprovalSafetyNoticeSchema = z.strictObject({
  id: messageId,
  role: z.literal('system'),
  timestamp: z.number().finite(),
  blocks: z.tuple([approvalSafetyDeniedInfoSchema]),
});

export const CoreChatApprovalResolutionInfoSchema = z.strictObject({
  type: z.literal('approval_resolution_info'),
  timestamp: z.number().finite(),
  resolvedBy: z.literal('mode-change'),
  mode: approvalMode,
  previousMode: approvalMode.optional(),
  titles: titles.min(1),
});

export const CoreChatApprovalModeReceiptSchema = z.strictObject({
  id: messageId,
  role: z.literal('system'),
  timestamp: z.number().finite(),
  blocks: z.tuple([CoreChatApprovalResolutionInfoSchema]),
});

export const CoreChatApprovalReceiptSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('safety_denied'),
    message: CoreChatApprovalSafetyNoticeSchema,
  }),
  z.strictObject({
    kind: z.literal('mode_change'),
    message: CoreChatApprovalModeReceiptSchema,
  }),
  z.strictObject({
    kind: z.literal('mode_change_correction'),
    messageId,
    titles,
  }),
]);

export const CoreChatApprovalReceiptSaveParamsSchema = z.strictObject({
  scope: CoreChatScopeSchema,
  chatId,
  receipt: CoreChatApprovalReceiptSchema,
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});

export const CoreChatApprovalReceiptSaveResultSchema = z.strictObject({
  saved: z.literal(true),
});

export function coreChatApprovalReceiptKey(
  chatIdValue: string,
  receipt: z.input<typeof CoreChatApprovalReceiptSchema>,
): string {
  return receipt.kind === 'mode_change_correction'
    ? `approval-receipt-correction:${chatIdValue}:${receipt.messageId}`
    : `approval-receipt:${chatIdValue}:${receipt.message.id}`;
}
