import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * `core.voice.speech.synthesize`: one spoken phrase in a paid cloud voice,
 * synthesized by the web core through the AI gateway and billed to AI
 * Credits. The desktop speech worker asks for each phrase through desktop
 * main; the free local voice stays the default and the fallback.
 *
 * The voice catalog lives here, not in core-runtime, because web production
 * code cannot import core-runtime and the shared Voice settings tab reads it
 * too. The server allowlists every model and voice against it; a client never
 * forwards an arbitrary provider voice.
 */

/** One cloud voice: a Canopy id, its label, and the gateway's `voice` value. */
export interface CloudSpeechVoice {
  /** Canopy id, distinct from the local voice ids (`af_bella`, ...). */
  readonly id: string;
  readonly label: string;
  /**
   * The value the gateway's `voice` field takes: the provider's voice id.
   */
  readonly gatewayVoice: string;
}

export interface CloudSpeechModel {
  readonly id: string;
  readonly label: string;
  readonly voices: readonly CloudSpeechVoice[];
  readonly defaultVoiceId: string;
  /** Supported speaking speeds, ascending; requests snap to the nearest. */
  readonly speeds: readonly number[];
  /** The gateway `outputFormat` that returns raw PCM16 mono. */
  readonly outputFormat: string;
  /** The sample rate `outputFormat` returns, used when the body is raw PCM. */
  readonly sampleRate: number;
  /**
   * Per-character price in USD, used only when the gateway reports no cost
   * for a request. `null` until the gateway spike shows it equals the
   * gateway's own cost; without either the request is not priced and no
   * audio is returned.
   */
  readonly usdPerCharacter: number | null;
  /**
   * Whether the gateway reports each request's cost in its response
   * (`providerMetadata.gateway.cost`). Confirmed for ElevenLabs speech.
   */
  readonly gatewayReportsCost: boolean;
}

export const CLOUD_SPEECH_MODELS = [
  {
    id: 'elevenlabs/eleven-v4-turbo',
    label: 'ElevenLabs v4 Turbo',
    voices: [
      { id: 'el_bella', label: 'Bella', gatewayVoice: 'hpp4J3VqNfWAUOO0d1Us' },
      { id: 'el_roger', label: 'Roger', gatewayVoice: 'CwhRBWXzGAHq8TQ4Fs17' },
      { id: 'el_sarah', label: 'Sarah', gatewayVoice: 'EXAVITQu4vr4xnSDxMaL' },
      { id: 'el_laura', label: 'Laura', gatewayVoice: 'FGY2WhTYpPnrIDTdsKH5' },
      {
        id: 'el_charlie',
        label: 'Charlie',
        gatewayVoice: 'IKne3meq5aSn9XLyUdCD',
      },
    ],
    defaultVoiceId: 'el_bella',
    // Provisional until the spike confirms the provider's range.
    speeds: [0.75, 1, 1.2],
    outputFormat: 'pcm_24000',
    sampleRate: 24_000,
    usdPerCharacter: null,
    gatewayReportsCost: true,
  },
] as const satisfies readonly CloudSpeechModel[];

/**
 * Whether a request to `model` can be priced: the gateway reports its cost,
 * or the catalog holds a per-character price. An unpriced model is never
 * offered, so the gateway is never paid for speech that cannot be billed.
 */
export function isCloudSpeechModelPriced(model: CloudSpeechModel): boolean {
  return model.gatewayReportsCost || model.usdPerCharacter !== null;
}

export type CloudSpeechModelId = (typeof CLOUD_SPEECH_MODELS)[number]['id'];

/** The cloud model catalog entry for `id`, or undefined when it is unknown. */
export function findCloudSpeechModel(id: string): CloudSpeechModel | undefined {
  return CLOUD_SPEECH_MODELS.find((model) => model.id === id);
}

export function isCloudSpeechModelId(id: string): id is CloudSpeechModelId {
  return findCloudSpeechModel(id) !== undefined;
}

/** Whether any catalog model lists `voiceId`. */
export function isCloudSpeechVoiceId(voiceId: string): boolean {
  return CLOUD_SPEECH_MODELS.some((model) =>
    model.voices.some((voice) => voice.id === voiceId),
  );
}

/** The voice `voiceId` of `model`, or undefined when the model lacks it. */
export function findCloudSpeechVoice(
  model: CloudSpeechModel,
  voiceId: string,
): CloudSpeechVoice | undefined {
  return model.voices.find((voice) => voice.id === voiceId);
}

/**
 * The speed a request runs at: clamped to the model's range and snapped to
 * its nearest step. No speed is 1×, snapped the same way.
 */
export function snapCloudSpeechSpeed(
  model: CloudSpeechModel,
  speed: number | undefined,
): number {
  const target = speed === undefined || !Number.isFinite(speed) ? 1 : speed;
  let best = model.speeds[0] ?? 1;
  for (const step of model.speeds) {
    if (Math.abs(step - target) < Math.abs(best - target)) best = step;
  }
  return best;
}

/**
 * Text length, the one unit every layer counts in: the request limit, the
 * desktop splitter, the `characters` result and a per-character price. UTF-16
 * code units, which is what a JSON Schema `maxLength` check in zod counts and
 * never fewer than the provider's billed characters.
 */
export function cloudSpeechTextLength(text: string): number {
  return text.length;
}

/** The longest text one request carries; the desktop splits longer phrases. */
export const CLOUD_SPEECH_MAX_TEXT = 1000;

/** Billing session and phrase ids. */
export const CLOUD_SPEECH_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/u;

/**
 * Desktop keys of signed-in, active, non-guest accounts only. The payer is
 * the verified work owner: personal or one of the account's organizations.
 */
export const VOICE_SPEECH_GRANT = 'core.voice.speech';

export const VOICE_SPEECH_ERROR_CODES = {
  /** Too many requests in flight, or too many characters this hour. */
  rateLimited: 'core.voice.speech.rateLimited',
  /** The gateway failed, timed out or returned unusable audio. */
  gatewayFailed: 'core.voice.speech.gatewayFailed',
} as const;

export const VOICE_SPEECH_SURFACES = [
  'read_aloud',
  'voice_mode',
  'call',
] as const;
export type VoiceSpeechSurface = (typeof VOICE_SPEECH_SURFACES)[number];

export const VoiceSpeechSynthesizeParamsSchema = z.strictObject({
  modelId: z.string().min(1).max(128),
  voiceId: z.string().min(1).max(64),
  text: z
    .string()
    .min(1)
    .max(CLOUD_SPEECH_MAX_TEXT)
    .refine((text) => text.trim().length > 0, {
      message: 'Text must not be only whitespace.',
    }),
  /** Requested speed; the server clamps and snaps it to the catalog. */
  speed: z.number().positive().max(4).optional(),
  surface: z.enum(VOICE_SPEECH_SURFACES),
  /** Minted by desktop main per read aloud or call. */
  sessionId: z.string().regex(CLOUD_SPEECH_ID_PATTERN),
  /** Unique within the session. */
  phraseId: z.string().regex(CLOUD_SPEECH_ID_PATTERN),
  /**
   * The work-owner claim (`personal` or `org:<uuid>`), as the
   * `x-canopy-work-owner` header carries it. Absent bills personal.
   */
  workOwner: z.string().min(1).max(64).optional(),
});
export type VoiceSpeechSynthesizeParams = z.output<
  typeof VoiceSpeechSynthesizeParamsSchema
>;

export const VOICE_SPEECH_UNAVAILABLE_REASONS = [
  'unfunded',
  'policy_blocked',
  'unsupported',
] as const;
export type VoiceSpeechUnavailableReason =
  (typeof VOICE_SPEECH_UNAVAILABLE_REASONS)[number];

export const VoiceSpeechSynthesizeResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('audio'),
    sampleRate: z.number().int().min(8000).max(48_000),
    /** Little-endian signed 16-bit mono PCM, base64. */
    pcm16Base64: z.string().min(1),
    /** The text's length in {@link cloudSpeechTextLength} units. */
    characters: z.number().int().min(1).max(CLOUD_SPEECH_MAX_TEXT),
  }),
  // A result, not an error: the desktop falls back to the free voice without
  // treating it as a failure.
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.enum(VOICE_SPEECH_UNAVAILABLE_REASONS),
  }),
]);
export type VoiceSpeechSynthesizeResult = z.output<
  typeof VoiceSpeechSynthesizeResultSchema
>;

// Web-core only. Do not compose into desktop or daemon definitions: the
// desktop calls it on the web core and serves it nowhere itself.
export const CORE_VOICE_SPEECH_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.voice.speech.synthesize': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      // A billing key derived from the request makes a repeat charge once;
      // `keyed` would persist the audio in Postgres for a day.
      idempotency: 'inherent',
      requiredGrants: [VOICE_SPEECH_GRANT],
      error: inherentOperationErrorSchema([
        VOICE_SPEECH_ERROR_CODES.rateLimited,
        VOICE_SPEECH_ERROR_CODES.gatewayFailed,
      ]),
      params: VoiceSpeechSynthesizeParamsSchema,
      result: VoiceSpeechSynthesizeResultSchema,
    }),
  },
);
