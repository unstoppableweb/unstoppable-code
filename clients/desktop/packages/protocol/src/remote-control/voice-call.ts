import { z } from 'zod';
import { VoiceChatTargetSchema } from '../canopy-core/core/voice/conversation';

export const VOICE_CALL_SIGNAL_CHANNEL = 'voice-call:signal';
export const VOICE_CALL_EVENT_CHANNEL = 'voice-call:event';

export const VOICE_CALL_PROTOCOL_VERSION = 2;

export const VOICE_CALL_LIMITS = {
  sdpBytes: 16 * 1024,
  candidateBytes: 1024,
  candidatesPerMessage: 32,
  candidatesPerCall: 128,
  iceServers: 4,
  iceUrlsPerServer: 4,
  connectTimeoutMs: 30_000,
  maxCallMs: 30 * 60_000,
  transcriptChars: 2_000,
} as const;

const CallIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/u, 'callId must be 16-64 URL-safe chars');

const HandoffIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/u, 'handoffId must be 16-64 URL-safe chars');

export const VOICE_CALL_GREETING_CHARS = 200;

const GreetingSchema = z
  .string()
  .trim()
  .min(1)
  .max(VOICE_CALL_GREETING_CHARS)
  .refine(
    (text) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text),
    'greeting must be one line of text',
  );

const SdpSchema = z
  .string()
  .min(1)
  .max(VOICE_CALL_LIMITS.sdpBytes)
  .refine((sdp) => sdp.startsWith('v=0'), 'not an SDP body');

export const VoiceIceCandidateSchema = z
  .object({
    candidate: z.string().max(VOICE_CALL_LIMITS.candidateBytes),
    sdpMid: z.string().max(32).nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).max(16).nullable().optional(),
  })
  .strict();
export type VoiceIceCandidate = z.infer<typeof VoiceIceCandidateSchema>;

export const VoiceIceServerSchema = z
  .object({
    urls: z
      .array(
        z
          .string()
          .max(256)
          .regex(/^(stun|turn|turns):/u),
      )
      .min(1)
      .max(VOICE_CALL_LIMITS.iceUrlsPerServer),
    username: z.string().max(256).optional(),
    credential: z.string().max(256).optional(),
  })
  .strict();
export type VoiceIceServer = z.infer<typeof VoiceIceServerSchema>;

export const VoiceLanguageModelSchema = z
  .object({
    placement: z.enum(['local', 'cloud']),
    label: z.string().max(128),
  })
  .strict();
export type VoiceLanguageModel = z.infer<typeof VoiceLanguageModelSchema>;

export const VOICE_CALL_UNAVAILABLE_REASONS = [
  'disabled',
  'speech_models_missing',
  'speech_models_downloading',
  'speech_models_unavailable',
  'language_model_unavailable',
  'busy',
] as const;
export type VoiceCallUnavailableReason =
  (typeof VOICE_CALL_UNAVAILABLE_REASONS)[number];

export const VOICE_SPEECH_MODEL_FAILURES = [
  'source_unavailable',
  'network',
  'checksum',
  'storage',
  'cancelled',
] as const;
export type VoiceSpeechModelFailure =
  (typeof VOICE_SPEECH_MODEL_FAILURES)[number];

const VoiceSpeechModelsFields = {
  state: z.enum(['downloading', 'verifying', 'installed', 'failed']),
  receivedBytes: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  failure: z.enum(VOICE_SPEECH_MODEL_FAILURES).optional(),
};
export const VoiceSpeechModelsSchema = z
  .object(VoiceSpeechModelsFields)
  .strict();
export type VoiceSpeechModels = z.infer<typeof VoiceSpeechModelsSchema>;

export const VoiceCallSignalRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('capabilities') }).strict(),
  z
    .object({
      op: z.literal('start'),
      callId: CallIdSchema,
      offer: z.object({ type: z.literal('offer'), sdp: SdpSchema }).strict(),
      target: VoiceChatTargetSchema,
      greeting: GreetingSchema.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('ice'),
      callId: CallIdSchema,
      candidates: z
        .array(VoiceIceCandidateSchema)
        .min(1)
        .max(VOICE_CALL_LIMITS.candidatesPerMessage),
    })
    .strict(),
  z
    .object({
      op: z.literal('control'),
      callId: CallIdSchema,
      action: z.enum(['mute', 'unmute', 'stop-speaking', 'begin']),
    })
    .strict(),
  z
    .object({
      op: z.literal('handoff'),
      callId: CallIdSchema,
      handoffId: HandoffIdSchema,
      action: z.enum(['confirm', 'decline']),
    })
    .strict(),
  z.object({ op: z.literal('hangup'), callId: CallIdSchema }).strict(),
]);
export type VoiceCallSignalRequest = z.infer<
  typeof VoiceCallSignalRequestSchema
>;

export const VoiceCallCapabilitiesSchema = z
  .object({
    version: z.literal(VOICE_CALL_PROTOCOL_VERSION),
    available: z.boolean(),
    reason: z.enum(VOICE_CALL_UNAVAILABLE_REASONS).optional(),
    speechModels: VoiceSpeechModelsSchema.optional(),
    languageModel: VoiceLanguageModelSchema.optional(),
    iceServers: z.array(VoiceIceServerSchema).max(VOICE_CALL_LIMITS.iceServers),
    relayOnly: z.boolean(),
    answerOnReady: z.literal(true).optional(),
  })
  .strict();
export type VoiceCallCapabilities = z.infer<typeof VoiceCallCapabilitiesSchema>;

export const VoiceCallStartResultSchema = z
  .object({
    callId: CallIdSchema,
    answer: z.object({ type: z.literal('answer'), sdp: SdpSchema }).strict(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type VoiceCallStartResult = z.infer<typeof VoiceCallStartResultSchema>;

export const VoiceCallStateSchema = z.enum([
  'connecting',
  'listening',
  'thinking',
  'speaking',
  'muted',
  'ended',
]);
export type VoiceCallState = z.infer<typeof VoiceCallStateSchema>;

export const VOICE_CALL_END_REASONS = [
  'hangup',
  'session_closed',
  'connect_timeout',
  'expired',
  'media_failed',
  'speech_failed',
  'replaced',
  'microphone_denied',
] as const;
export type VoiceCallEndReason = (typeof VOICE_CALL_END_REASONS)[number];

export const VoiceHandoffStatusSchema = z.enum([
  'proposed',
  'sent',
  'working',
  'waiting',
  'done',
  'failed',
  'declined',
]);
export type VoiceHandoffStatus = z.infer<typeof VoiceHandoffStatusSchema>;

export const VoiceCallEventSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('ice'),
      callId: CallIdSchema,
      candidates: z
        .array(VoiceIceCandidateSchema)
        .min(1)
        .max(VOICE_CALL_LIMITS.candidatesPerMessage),
    })
    .strict(),
  z
    .object({
      kind: z.literal('state'),
      callId: CallIdSchema,
      state: VoiceCallStateSchema,
      reason: z.enum(VOICE_CALL_END_REASONS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('caption'),
      callId: CallIdSchema,
      role: z.enum(['user', 'assistant']),
      text: z.string().max(VOICE_CALL_LIMITS.transcriptChars),
      final: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('handoff'),
      callId: CallIdSchema,
      handoffId: HandoffIdSchema,
      status: VoiceHandoffStatusSchema,
      title: z.string().max(200),
      request: z.string().max(VOICE_CALL_LIMITS.transcriptChars).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('greeting-ready'),
      callId: CallIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('speech-models'),
      ...VoiceSpeechModelsFields,
    })
    .strict(),
]);
export type VoiceCallEvent = z.infer<typeof VoiceCallEventSchema>;
