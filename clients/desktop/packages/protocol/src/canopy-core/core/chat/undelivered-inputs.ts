import { z } from 'zod';

export const CORE_CHAT_UNDELIVERED_INPUTS_MAX = 100;

export const CORE_CHAT_UNDELIVERED_INPUT_STATES = [
  'sending',
  'pending',
  'cancelling',
  'editing',
  'cancelled',
  'uncertain',
] as const;

export const CoreChatUndeliveredInputSchema = z.object({
  id: z.string().min(1).max(512),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  state: z.enum(CORE_CHAT_UNDELIVERED_INPUT_STATES),
  text: z.string(),
  draft: z.string().optional(),
  reason: z.string().optional(),
  editResubmits: z.boolean().optional(),
  editToken: z.uuid().optional(),
  notDelivered: z.literal(true).optional(),
  generatedBy: z.enum(['answer', 'automation']).optional(),
  watcherFired: z.record(z.string(), z.unknown()).optional(),
  agentSent: z.record(z.string(), z.unknown()).optional(),
  attachmentCount: z.number().int().min(1).optional(),
});
export type CoreChatUndeliveredInput = z.output<
  typeof CoreChatUndeliveredInputSchema
>;

export const CoreChatUndeliveredInputsSchema = z
  .array(CoreChatUndeliveredInputSchema)
  .max(CORE_CHAT_UNDELIVERED_INPUTS_MAX);
