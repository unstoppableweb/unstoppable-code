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
  /**
   * The provider markup for each delivery cue the model performs, put
   * before the phrase it colors. Only cues confirmed through the gateway are
   * listed; a model without one speaks every phrase plainly.
   */
  readonly deliveryTags?: Readonly<Partial<Record<VoiceDeliveryCue, string>>>;
}

/**
 * How a spoken line is delivered, apart from its words: a small
 * allowlist, never free text, so nothing a model writes becomes a provider
 * instruction. The words stay clean everywhere (captions, the chat, the
 * local voice); a cue reaches only a cloud model whose catalog entry maps
 * it, and at most one opens a phrase.
 *
 * - `warm`: a greeting, a friendly welcome back.
 * - `curious`: a real follow-up question.
 * - `thoughtful`: weighing something ("Hmm, let me think it through.").
 * - `amused`: a brief chuckle when the person is joking. Never about a
 *   problem, a mistake or the person.
 * - `reassuring`: calm after something went wrong or the person is stressed.
 */
export const VOICE_DELIVERY_CUES = [
  'warm',
  'curious',
  'thoughtful',
  'amused',
  'reassuring',
] as const;
export type VoiceDeliveryCue = (typeof VOICE_DELIVERY_CUES)[number];
export const VoiceDeliveryCueSchema = z.enum(VOICE_DELIVERY_CUES);

export function isVoiceDeliveryCue(value: unknown): value is VoiceDeliveryCue {
  return (
    typeof value === 'string' &&
    (VOICE_DELIVERY_CUES as readonly string[]).includes(value)
  );
}

/**
 * ElevenLabs v4 and v3 audio tags
 * (https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices),
 * each heard through the gateway with the catalog's voices: performed, never
 * read aloud. Tags are billed as characters like the words.
 */
const ELEVENLABS_DELIVERY_TAGS = {
  warm: '[warmly]',
  curious: '[curious]',
  thoughtful: '[thoughtful]',
  amused: '[chuckles]',
  reassuring: '[reassuring]',
} as const satisfies Record<VoiceDeliveryCue, string>;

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
    deliveryTags: ELEVENLABS_DELIVERY_TAGS,
  },
] as const satisfies readonly CloudSpeechModel[];

/**
 * The text cloud synthesis speaks for `text` delivered with `cue`: the
 * model's tag before the words, or the words alone when the model maps no
 * such cue or there is none. Rendered only where the request is made, so the
 * markup never reaches captions, the chat or the local voice. The tag counts
 * toward {@link CLOUD_SPEECH_MAX_TEXT} and is billed like the words: split
 * and count the rendered text, never the words alone.
 */
export function renderCloudSpeechText(
  model: CloudSpeechModel,
  text: string,
  cue: VoiceDeliveryCue | undefined,
): string {
  if (model.deliveryTags === undefined) return text;
  // A model that performs tags would also perform a direction in the words
  // (a chat reply read aloud that says "[laughs]"): only the typed cue may
  // direct it. Text that is nothing but one keeps it, as before.
  const stripped = withoutStageDirections(text);
  const words = stripped.length > 0 ? stripped : text;
  const tag = cue === undefined ? undefined : model.deliveryTags[cue];
  return tag === undefined ? words : `${tag} ${words}`;
}

/** What a direction may start with, before its sound or manner. */
const DIRECTION_LEAD =
  'starts|begins|soft|softly|quiet|quietly|nervous|nervously|slight|small|little|short|long|deep|big|loud|loudly';
/**
 * A sound a speech direction names: never a word of ordinary prose, so it
 * counts in parentheses too ("(sighs)").
 */
const DIRECTION_SOUND = [
  'laugh(?:s|ing|ter)?',
  'chuckl(?:e|es|ing)',
  'giggl(?:e|es|ing)',
  'snort(?:s|ing)?',
  'sigh(?:s|ing)?',
  'exhal(?:e|es|ing)',
  'inhal(?:e|es|ing)',
  'gasp(?:s|ing)?',
  'cough(?:s|ing)?',
  'clears throat',
  'sob(?:s|bing)?',
  'wheez(?:e|es|ing)',
  'groan(?:s|ing)?',
  'yawn(?:s|ing)?',
].join('|');
/**
 * A manner, or a sound that is also an ordinary word ("Whisper", "pause"):
 * a direction only in square brackets.
 */
const DIRECTION_MANNER = [
  'whisper(?:s|ing)?',
  'cr(?:y|ies|ying)',
  'sings?|singing',
  'shout(?:s|ing)?',
  'pause',
  'sarcastic(?:ally)?',
  'mischievous(?:ly)?',
  'excited(?:ly)?',
  'thoughtful(?:ly)?',
  'warmly',
  'curious(?:ly)?',
  'reassuring(?:ly)?',
  'sympathetic(?:ally)?',
].join('|');
/** What may follow it: a manner ("softly"), alone or after a comma. */
const DIRECTION_TRAIL =
  'softly|quietly|loudly|warmly|nervously|harder|a little|out loud|to (?:self|myself|himself|herself|themselves)';
const directionBody = (words: string): string =>
  `\\s*(?:(?:${DIRECTION_LEAD})\\s+)?(?:${words})(?:,?\\s+(?:${DIRECTION_TRAIL}))*\\s*`;
const STAGE_DIRECTION = new RegExp(
  `\\[${directionBody(`${DIRECTION_SOUND}|${DIRECTION_MANNER}`)}\\]|\\(${directionBody(DIRECTION_SOUND)}\\)`,
  'giu',
);
/** Stands in for a removed direction while the gaps it left are joined. */
const REMOVED = '\u0000';

/**
 * `text` without speech directions in brackets ("[laughs]", "[short pause]",
 * "[whispers]") or, for a sound, parentheses ("(sighs softly)"), which a
 * tag-capable voice performs and the local voice reads out. Only
 * directions: a bracket of anything else ("[sic]", "[main]", "(Whisper)",
 * "[1]") stays as written, and only the space a direction leaves is tidied.
 */
export function withoutStageDirections(text: string): string {
  if (text.includes(REMOVED)) return text;
  const parts = text.replace(STAGE_DIRECTION, REMOVED).split(REMOVED);
  if (parts.length === 1) return text;
  // Only the gaps directions left are tidied: "Sure [laughs]." reads
  // "Sure.", "a [laughs] b" reads "a b", and the rest stays as written.
  let joined = parts[0] ?? '';
  for (const part of parts.slice(1)) {
    const left = joined.replace(/[ \t]+$/u, '');
    const right = part.replace(/^[ \t]+/u, '');
    const gap =
      left.length === 0 ||
      right.length === 0 ||
      /^[,.!?\s]/u.test(right) ||
      /\s$/u.test(left)
        ? ''
        : ' ';
    joined = `${left}${gap}${right}`;
  }
  return joined.trim();
}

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
