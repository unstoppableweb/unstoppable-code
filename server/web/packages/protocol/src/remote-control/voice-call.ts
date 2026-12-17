import { z } from 'zod';
import { VoiceChatTargetSchema } from '../canopy-core/core/voice/conversation';

/**
 * Conversational voice calls from a paired phone or from web Remote Control
 * (mobile and browser controllers only; CAN-8620 added browsers).
 *
 * The phone (or browser; "phone" below means either) is the microphone and
 * speaker; the desktop runs the conversation with voice mode's voice agent,
 * tied to the chat the phone names when it starts the call. Media flows on a WebRTC peer connection (Opus over
 * DTLS-SRTP, direct ICE first, TURN when configured). The Remote Control
 * session carries only the signaling below, on one request channel and one
 * push channel. Audio never travels over the session.
 *
 * A host announces `HelloResult.features.voiceCall` to mobile and browser
 * controllers when it serves these channels. An older host announces nothing and
 * refuses the channel, so the phone offers no call there.
 *
 * Version 2 (CAN-8781): `start` names the call's chat, and the voice agent
 * sends its handoffs there itself; the phone only answers a proposed one.
 * A phone reads `capabilities.version` and offers no call to a host on
 * another version.
 *
 * Still version 2, additively (CAN-8781 step 2): a host whose speech models
 * are missing downloads them when a phone asks for capabilities or starts a
 * call. Capabilities answer `speech_models_downloading` or
 * `speech_models_unavailable` with `speechModels`, and `speech-models`
 * events report progress to the phone that asked. A phone that predates
 * them shows its generic unavailable text and drops the event.
 *
 * Still version 2, additively: a host that announces
 * `capabilities.answerOnReady` takes an optional `greeting` in `start`.
 * It renders that line's audio and holds it, sends `greeting-ready` once its
 * media is connected and the audio is held, and plays it when the phone
 * sends the `begin` control, so the phone can ring until the call can
 * speak. A phone sends `greeting` only to such a host (`start` is strict);
 * a start without one greets on connect as before.
 */

/** Phone or browser → desktop: every call operation (`ipc.invoke`). */
export const VOICE_CALL_SIGNAL_CHANNEL = 'voice-call:signal';
/** Desktop → the calling session only (`ipc.push`). */
export const VOICE_CALL_EVENT_CHANNEL = 'voice-call:event';

export const VOICE_CALL_PROTOCOL_VERSION = 2;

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

/** A phone's opening line for its call: one short sentence or two. */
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

/**
 * `speech_models_missing` is desktop voice mode's, which downloads the
 * models itself. A phone's call answers `speech_models_downloading` while
 * the host downloads them for it, or `speech_models_unavailable` when it
 * can't (`speechModels.failure` says why).
 */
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

/**
 * Why the host can't get its speech models for a call. `source_unavailable`:
 * this build has no download location. `network`: a download failed or
 * ended early. `checksum`: a file didn't match its pinned hash. `storage`:
 * writing the files failed, such as a full disk. `cancelled`: someone
 * stopped the download on the computer.
 */
export const VOICE_SPEECH_MODEL_FAILURES = [
  'source_unavailable',
  'network',
  'checksum',
  'storage',
  'cancelled',
] as const;
export type VoiceSpeechModelFailure =
  (typeof VOICE_SPEECH_MODEL_FAILURES)[number];

/**
 * The host's speech models (recognition and voices together) while it gets
 * them for a call. Byte counts sum both downloads.
 */
const VoiceSpeechModelsFields = {
  state: z.enum(['downloading', 'verifying', 'installed', 'failed']),
  receivedBytes: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
  /** Only while `failed`. */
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
      /**
       * The chat the call talks to: the chat the phone started it from, or
       * an Orchestrator chat the phone opened for it (its Work Entry is the
       * worktree). Its agent receives the call's handoffs. A chat that is
       * gone, read-only or not a chat refuses the call with
       * `voice_call_chat_unavailable`.
       */
      target: VoiceChatTargetSchema,
      /**
       * Only to a host that announced `answerOnReady`: the line the call
       * opens with, chosen by the phone. The host holds its audio until
       * `begin` instead of greeting on connect.
       */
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
      /**
       * `mute` stops listening, `unmute` resumes it, `stop-speaking` cancels
       * the reply being spoken. None of them cancels a handed-off task.
       * `begin` answers a call whose start carried a greeting, once the
       * host sent `greeting-ready`: the greeting plays and listening
       * starts. Ignored before that, and after it once.
       */
      action: z.enum(['mute', 'unmute', 'stop-speaking', 'begin']),
    })
    .strict(),
  z
    .object({
      /**
       * A tap answering a handoff the voice agent proposed (the ask-first
       * setting), instead of saying yes or no. The voice agent sends it.
       */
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
    /**
     * With `speech_models_downloading` or `speech_models_unavailable`: the
     * download's progress, or why it can't run.
     */
    speechModels: VoiceSpeechModelsSchema.optional(),
    languageModel: VoiceLanguageModelSchema.optional(),
    /** Short-lived; fetched again for every call. */
    iceServers: z.array(VoiceIceServerSchema).max(VOICE_CALL_LIMITS.iceServers),
    /** Use TURN relays only (a forced-relay test setting on the host). */
    relayOnly: z.boolean(),
    /**
     * The host takes `start.greeting`, sends `greeting-ready` and waits for
     * `begin`. Absent from a host that predates it.
     */
    answerOnReady: z.literal(true).optional(),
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
 * A handoff's progress, as the voice agent reports it. `proposed` waits for
 * the person's yes or no; `sent` reached the call's chat; `working`,
 * `waiting` (on the person: an approval or question) and `done` follow that
 * chat's turn. Hanging up stops reporting; it never cancels the task.
 */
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
      /** Stable per handoff; the handed-off message's ID in the chat. */
      handoffId: HandoffIdSchema,
      status: VoiceHandoffStatusSchema,
      title: z.string().max(200),
      /** The request as the chat's agent receives it, to show the person. */
      request: z.string().max(VOICE_CALL_LIMITS.transcriptChars).optional(),
    })
    .strict(),
  z
    .object({
      /**
       * A call whose start carried a greeting can speak: its media is
       * connected and the greeting's audio is rendered and held. The phone
       * stops ringing and sends `begin`. Sent once per call.
       */
      kind: z.literal('greeting-ready'),
      callId: CallIdSchema,
    })
    .strict(),
  z
    .object({
      /**
       * Speech model download progress, to the phone session that asked for
       * capabilities or a call while the models were missing. Not tied to a
       * call: one starts once they are `installed`. The last event is
       * `installed` or `failed`.
       */
      kind: z.literal('speech-models'),
      ...VoiceSpeechModelsFields,
    })
    .strict(),
]);
export type VoiceCallEvent = z.infer<typeof VoiceCallEventSchema>;
