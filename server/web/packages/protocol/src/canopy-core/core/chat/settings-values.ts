import { z } from 'zod';

const MAX_TEXT_LENGTH = 512 * 1024;
const MAX_INSTRUCTION_ID_LENGTH = 256;
const text = z.string().min(1).max(MAX_TEXT_LENGTH);
const time = z.number().finite().nonnegative();

export const CORE_CHAT_MAX_ARTIFACT_CARRY_BYTES = 512 * 1024;

export const CORE_CHAT_MAX_INSTRUCTION_BYTES = 512 * 1024;

export const CoreChatAiCreditsRoutingSchema = z.strictObject({
  active: z.boolean(),
  scope: z.enum(['session', 'persistent']),
  activatedAt: time,
  resetsAt: time.optional(),
  modelId: text.optional(),
});

export const CoreChatSharedRunSchema = z.strictObject({
  externalId: text,
  teamId: text.optional(),
  teamName: text.optional(),
  organizationId: text.optional(),
  organizationName: text.optional(),
  shareScope: z.enum(['private', 'team', 'organization']),
  sharedAt: text,
  commentRevision: z.number().int().nonnegative().optional(),
  unreadCommentCount: z.number().int().nonnegative().optional(),
});

export const CoreChatPendingSystemInstructionsSchema = z.array(
  z.strictObject({
    id: z.string().min(1).max(MAX_INSTRUCTION_ID_LENGTH),
    text: z.string().max(MAX_TEXT_LENGTH),
  }),
);

export const CoreChatTrackedPlanSourceSchema = z.enum([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
  'pipeline',
  'imported',
  'detected',
]);

export const CoreChatTrackedPlanReviewStatusSchema = z.enum([
  'pending',
  'approved',
  'dismissed',
]);
