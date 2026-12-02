import { z } from 'zod';

/**
 * Conversational voice calls from a paired phone (mobile controllers only).
 *
 * The phone is the microphone and speaker; the desktop runs the
 * conversation. Media flows on a WebRTC peer connection (Opus over
 * DTLS-SRTP, direct ICE first, TURN when configured). The Remote Control
 * session carries only the signaling below, on one request channel and one
 * push channel. Audio never travels over the session.
 *
 * A host announces `HelloResult.features.voiceCall` to mobile controllers
 * when it serves these channels. An older host announces nothing and
 * refuses the channel, so the phone offers no call there.
 */

/** Mobile → desktop: every call operation (`ipc.invoke`). */
export const VOICE_CALL_SIGNAL_CHANNEL = 'voice-call:signal';
/** Desktop → the calling phone's session only (`ipc.push`). */
export const VOICE_CALL_EVENT_CHANNEL = 'voice-call:event';

export const VOICE_CALL_PROTOCOL_VERSION = 1;

/** Upper bounds the host enforces on every signaling message. */
export const VOICE_CALL_LIMITS = {
  sdpBytes: 16 * 1024,
  candidateBytes: 1024,
  candidatesPerMessage: 32,
  candidatesPerCall: 128,
  iceServers: 4,
  iceUrlsPerServer: 4,
  /** A call that has not connected media by then ends. */
  connectTimeoutMs: 30_000,
  /** The longest call the host serves. */
  maxCallMs: 30 * 60_000,
  /** Transcript text on an event, in characters. */
  transcriptChars: 2_000,
} as const;

const CallIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/u, 'callId must be 16-64 URL-safe chars');

const HandoffIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/u, 'handoffId must be 16-64 URL-safe chars');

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

/** Where the conversation's text model runs, as the person chose it. */
export const VoiceLanguageModelSchema = z
  .object({
    /** `local`: on this computer only. `cloud`: explicitly selected hosted text. */
    placement: z.enum(['local', 'cloud']),
    /** A display label, such as the model name. */
    label: z.string().max(128),
  })
  .strict();
export type VoiceLanguageModel = z.infer<typeof VoiceLanguageModelSchema>;

export const VOICE_CALL_UNAVAILABLE_REASONS = [
  'disabled',
  'speech_models_missing',
  'language_model_unavailable',
  'busy',
] as const;
export type VoiceCallUnavailableReason =
  (typeof VOICE_CALL_UNAVAILABLE_REASONS)[number];

export const VoiceCallSignalRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('capabilities') }).strict(),
  z
    .object({
      op: z.literal('start'),
      callId: CallIdSchema,
      offer: z.object({ type: z.literal('offer'), sdp: SdpSchema }).strict(),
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
      /**
       * `mute` stops listening, `unmute` resumes it, `stop-speaking` cancels
       * the reply being spoken. None of them cancels a handed-off task.
       */
      action: z.enum(['mute', 'unmute', 'stop-speaking']),
    })
    .strict(),
  z
    .object({
      /**
       * The phone's side of a handoff the call proposed. `confirm` and
       * `decline` answer the proposal (a tap, instead of saying yes or no).
       * `sent` reports the Orchestrator send the phone made through its own
       * Orchestrator channels, with the handoff ID as the send's
       * `userMessageId`; `failed` reports that it could not send.
       */
      op: z.literal('handoff'),
      callId: CallIdSchema,
      handoffId: HandoffIdSchema,
      action: z.enum(['confirm', 'decline', 'sent', 'failed']),
      worktreeId: z.string().min(1).max(256).optional(),
      chatId: z.string().min(1).max(256).optional(),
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
    languageModel: VoiceLanguageModelSchema.optional(),
    /** Short-lived; fetched again for every call. */
    iceServers: z.array(VoiceIceServerSchema).max(VOICE_CALL_LIMITS.iceServers),
    /** Use TURN relays only (a forced-relay test setting on the host). */
    relayOnly: z.boolean(),
  })
  .strict();
export type VoiceCallCapabilities = z.infer<typeof VoiceCallCapabilitiesSchema>;

export const VoiceCallStartResultSchema = z
  .object({
    callId: CallIdSchema,
    answer: z.object({ type: z.literal('answer'), sdp: SdpSchema }).strict(),
    /** Epoch ms after which the host ends the call. */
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
  /** Desktop voice mode: the microphone was refused. */
  'microphone_denied',
] as const;
export type VoiceCallEndReason = (typeof VOICE_CALL_END_REASONS)[number];

/**
 * A handoff's progress. `proposed` waits for the person's yes or no;
 * `confirmed` asks the phone to send it; `sent`, `working`, `waiting` (on
 * the person: an approval or question) and `done` follow the Orchestrator
 * turn. Hanging up stops reporting; it never cancels the task.
 */
export const VoiceHandoffStatusSchema = z.enum([
  'proposed',
  'confirmed',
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
      /** Live captions for the phone. Shown, never stored by the call. */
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
      /** Stable per handoff; equals the send's idempotency key. */
      handoffId: HandoffIdSchema,
      status: VoiceHandoffStatusSchema,
      title: z.string().max(200),
      /** The task text to send, on `proposed` and `confirmed`. */
      request: z.string().max(VOICE_CALL_LIMITS.transcriptChars).optional(),
      /** The Orchestrator chat that holds the task, once sent. */
      chatId: z.string().max(256).optional(),
    })
    .strict(),
]);
export type VoiceCallEvent = z.infer<typeof VoiceCallEventSchema>;
