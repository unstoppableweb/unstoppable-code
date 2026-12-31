import { z } from 'zod';
import { VoiceDeliveryCueSchema } from './speech';

export const VOICE_TURN_MAX_CHARS = 2_000;

const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u);

export const VoiceSessionIdSchema = OpaqueIdSchema;
export const VoiceUtteranceIdSchema = OpaqueIdSchema;
export const VoiceHandoffIdSchema = OpaqueIdSchema;

export const VoiceChatTargetSchema = z.strictObject({
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(256),
});
export type VoiceChatTarget = z.output<typeof VoiceChatTargetSchema>;

export const VoiceAgentHandoffStatusSchema = z.enum([
  'proposed',
  'sent',
  'working',
  'waiting',
  'done',
  'failed',
  'declined',
]);
export type VoiceAgentHandoffStatus = z.output<
  typeof VoiceAgentHandoffStatusSchema
>;

export const VoiceAgentHandoffSchema = z.strictObject({
  handoffId: VoiceHandoffIdSchema,
  title: z.string().min(1).max(200),
  request: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
  status: VoiceAgentHandoffStatusSchema,
});
export type VoiceAgentHandoff = z.output<typeof VoiceAgentHandoffSchema>;

const SpokenTextSchema = z.string().max(VOICE_TURN_MAX_CHARS);

export const PairedSenderSchema = z.strictObject({
  controllerDeviceId: z.string().min(1).max(256),
  bridgeId: z.number().int().positive(),
  ownerInstance: z.uuid(),
  senderLabel: z.string().max(64).optional(),
});
export type PairedSender = z.output<typeof PairedSenderSchema>;

export const VoiceBridgeIdentitySchema = z.strictObject({
  controllerDeviceId: z.string().min(1).max(256),
  bridgeId: z.number().int().positive(),
  ownerInstance: z.uuid(),
});
export type VoiceBridgeIdentity = z.output<typeof VoiceBridgeIdentitySchema>;

export const VOICE_SEND_LOGIN_REVISION = 2;

export const VoiceSenderLoginSchema = z.strictObject({
  claudeLogin: z.enum(['saved', 'shell']),
  serviceLogins: z.literal(true).optional(),
});
export type VoiceSenderLogin = z.output<typeof VoiceSenderLoginSchema>;

export const VoiceAgentReplyParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  bridge: VoiceBridgeIdentitySchema.optional(),
  login: VoiceSenderLoginSchema.optional(),
  sessionId: VoiceSessionIdSchema,
  utteranceId: VoiceUtteranceIdSchema,
  text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
});
export type VoiceAgentReplyParams = z.output<
  typeof VoiceAgentReplyParamsSchema
>;

export const VoiceAgentReplySchema = z.strictObject({
  say: SpokenTextSchema,
  handoff: VoiceAgentHandoffSchema.nullable(),
  delivery: VoiceDeliveryCueSchema.optional(),
});
export type VoiceAgentReply = z.output<typeof VoiceAgentReplySchema>;

export const VoiceHandoffAnswerParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  bridge: VoiceBridgeIdentitySchema.optional(),
  login: VoiceSenderLoginSchema.optional(),
  sessionId: VoiceSessionIdSchema,
  handoffId: VoiceHandoffIdSchema,
  answer: z.enum(['send', 'decline']),
  spoken: z
    .strictObject({
      utteranceId: VoiceUtteranceIdSchema,
      text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
    })
    .optional(),
});
export type VoiceHandoffAnswerParams = z.output<
  typeof VoiceHandoffAnswerParamsSchema
>;

export const VoiceHandoffReportParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  bridge: VoiceBridgeIdentitySchema.optional(),
  sessionId: VoiceSessionIdSchema,
  handoffId: VoiceHandoffIdSchema,
});
export type VoiceHandoffReportParams = z.output<
  typeof VoiceHandoffReportParamsSchema
>;

export const VoiceHandoffFollowParamsSchema = z.strictObject({
  target: VoiceChatTargetSchema,
  bridge: VoiceBridgeIdentitySchema.optional(),
  sessionId: VoiceSessionIdSchema,
  text: z.string().min(1).max(VOICE_TURN_MAX_CHARS),
  sentAfter: z.number().int().nonnegative(),
});
export type VoiceHandoffFollowParams = z.output<
  typeof VoiceHandoffFollowParamsSchema
>;

export const VoiceHandoffFollowResultSchema = z.strictObject({
  handoff: VoiceAgentHandoffSchema.nullable(),
});
export type VoiceHandoffFollowResult = z.output<
  typeof VoiceHandoffFollowResultSchema
>;

export const VoiceHandoffReportSchema = z.strictObject({
  status: VoiceAgentHandoffStatusSchema,
  say: SpokenTextSchema.nullable(),
});
export type VoiceHandoffReport = z.output<typeof VoiceHandoffReportSchema>;
