import { z } from 'zod';
import { VoiceChatTargetSchema } from '@canopy/protocol/canopy-core';

const CallIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u);

export type VoiceHomeSendOutcome = 'started' | 'blocked';

export const VOICE_MODE_HOME_HANDOVER_MS = 20_000;

export const VoiceLocalRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('capabilities') }).strict(),
  z
    .object({
      op: z.literal('start'),
      target: VoiceChatTargetSchema.nullable(),
    })
    .strict(),
  z
    .object({
      op: z.literal('retarget'),
      callId: CallIdSchema,
      target: VoiceChatTargetSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal('home-send'),
      callId: CallIdSchema,
      outcome: z.enum(['started', 'blocked']),
    })
    .strict(),
  z.object({ op: z.literal('stop'), callId: CallIdSchema }).strict(),
  z
    .object({
      op: z.literal('control'),
      callId: CallIdSchema,
      action: z.enum(['mute', 'unmute', 'stop-speaking']),
    })
    .strict(),
  z
    .object({
      op: z.literal('handoff'),
      callId: CallIdSchema,
      handoffId: CallIdSchema,
      action: z.enum(['confirm', 'decline']),
    })
    .strict(),
]);
export type VoiceLocalRequest = z.infer<typeof VoiceLocalRequestSchema>;

export interface VoiceLocalStartResult {
  readonly callId: string;
}
