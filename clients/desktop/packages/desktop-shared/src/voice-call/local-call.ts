import { z } from 'zod';
import { VoiceChatTargetSchema } from '@canopy/protocol/canopy-core';

/**
 * Desktop voice mode (`voice-call:local`): a conversation with this
 * computer through its own microphone and speakers, started from a chat
 * composer in one of its app windows (CAN-8468). Never tunneled: no phone,
 * pairing, signaling or relay. The call's events arrive on
 * `voice-call:local-event` in the same shapes as a phone call's
 * (`VoiceCallEvent`). `target` is the chat the voice agent belongs to; null
 * on Home, whose first turn opens a chat (`retarget`).
 */
const CallIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u);

/**
 * How Home's send of its first spoken turn went (CAN-8638): `started` once
 * Home began sending it, `blocked` when Home refused it or the send failed
 * before a chat opened.
 */
export type VoiceHomeSendOutcome = 'started' | 'blocked';

/**
 * How long voice mode on Home waits for the chat its first turn opened
 * (CAN-8468). The window and main use the same window, so a turn after it
 * lapses is treated as Home's first turn again on both sides.
 */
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
