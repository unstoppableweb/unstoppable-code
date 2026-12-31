import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export interface CloudSpeechVoice {
  readonly id: string;
  readonly label: string;
  readonly gatewayVoice: string;
}

export interface CloudSpeechModel {
  readonly id: string;
  readonly label: string;
  readonly voices: readonly CloudSpeechVoice[];
  readonly defaultVoiceId: string;
  readonly speeds: readonly number[];
  readonly outputFormat: string;
  readonly sampleRate: number;
  readonly usdPerCharacter: number | null;
  readonly gatewayReportsCost: boolean;
  readonly deliveryTags?: Readonly<Partial<Record<VoiceDeliveryCue, string>>>;
}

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
    speeds: [0.75, 1, 1.2],
    outputFormat: 'pcm_24000',
    sampleRate: 24_000,
    usdPerCharacter: null,
    gatewayReportsCost: true,
    deliveryTags: ELEVENLABS_DELIVERY_TAGS,
  },
] as const satisfies readonly CloudSpeechModel[];

export function renderCloudSpeechText(
  model: CloudSpeechModel,
  text: string,
  cue: VoiceDeliveryCue | undefined,
): string {
  if (model.deliveryTags === undefined) return text;
  const stripped = withoutStageDirections(text);
  const words = stripped.length > 0 ? stripped : text;
  const tag = cue === undefined ? undefined : model.deliveryTags[cue];
  return tag === undefined ? words : `${tag} ${words}`;
}

const DIRECTION_LEAD =
  'starts|begins|soft|softly|quiet|quietly|nervous|nervously|slight|small|little|short|long|deep|big|loud|loudly';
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
const DIRECTION_TRAIL =
  'softly|quietly|loudly|warmly|nervously|harder|a little|out loud|to (?:self|myself|himself|herself|themselves)';
const directionBody = (words: string): string =>
  `\\s*(?:(?:${DIRECTION_LEAD})\\s+)?(?:${words})(?:,?\\s+(?:${DIRECTION_TRAIL}))*\\s*`;
const STAGE_DIRECTION = new RegExp(
  `\\[${directionBody(`${DIRECTION_SOUND}|${DIRECTION_MANNER}`)}\\]|\\(${directionBody(DIRECTION_SOUND)}\\)`,
  'giu',
);
const REMOVED = '\u0000';

export function withoutStageDirections(text: string): string {
  if (text.includes(REMOVED)) return text;
  const parts = text.replace(STAGE_DIRECTION, REMOVED).split(REMOVED);
  if (parts.length === 1) return text;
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

export function isCloudSpeechModelPriced(model: CloudSpeechModel): boolean {
  return model.gatewayReportsCost || model.usdPerCharacter !== null;
}

export type CloudSpeechModelId = (typeof CLOUD_SPEECH_MODELS)[number]['id'];

export function findCloudSpeechModel(id: string): CloudSpeechModel | undefined {
  return CLOUD_SPEECH_MODELS.find((model) => model.id === id);
}

export function isCloudSpeechModelId(id: string): id is CloudSpeechModelId {
  return findCloudSpeechModel(id) !== undefined;
}

export function isCloudSpeechVoiceId(voiceId: string): boolean {
  return CLOUD_SPEECH_MODELS.some((model) =>
    model.voices.some((voice) => voice.id === voiceId),
  );
}

export function findCloudSpeechVoice(
  model: CloudSpeechModel,
  voiceId: string,
): CloudSpeechVoice | undefined {
  return model.voices.find((voice) => voice.id === voiceId);
}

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

export function cloudSpeechTextLength(text: string): number {
  return text.length;
}

export const CLOUD_SPEECH_MAX_TEXT = 1000;

export const CLOUD_SPEECH_ID_PATTERN = /^[A-Za-z0-9_-]{8,80}$/u;

export const VOICE_SPEECH_GRANT = 'core.voice.speech';

export const VOICE_SPEECH_ERROR_CODES = {
  rateLimited: 'core.voice.speech.rateLimited',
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
  speed: z.number().positive().max(4).optional(),
  surface: z.enum(VOICE_SPEECH_SURFACES),
  sessionId: z.string().regex(CLOUD_SPEECH_ID_PATTERN),
  phraseId: z.string().regex(CLOUD_SPEECH_ID_PATTERN),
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
    pcm16Base64: z.string().min(1),
    characters: z.number().int().min(1).max(CLOUD_SPEECH_MAX_TEXT),
  }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.enum(VOICE_SPEECH_UNAVAILABLE_REASONS),
  }),
]);
export type VoiceSpeechSynthesizeResult = z.output<
  typeof VoiceSpeechSynthesizeResultSchema
>;

export const CORE_VOICE_SPEECH_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.voice.speech.synthesize': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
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
