import { z } from 'zod';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { DICTATION_GRANTS } from './operations';

export const DICTATION_SESSION_ERROR_CODES = [
  'core.dictation.sessionActive',
  'core.dictation.sessionNotFound',
  'core.dictation.modelMissing',
  'core.dictation.engineFailed',
  'core.dictation.unavailable',
] as const;

export const DictationSessionErrorSchema = inherentOperationErrorSchema(
  DICTATION_SESSION_ERROR_CODES,
);

export const DICTATION_AUDIO_MAX_BYTES = 64_000;
export const DICTATION_TEXT_MAX_LENGTH = 100_000;

export const DictationSessionIdSchema = z.string().min(1).max(128);

export const DictationSessionEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('started') }),
  z.strictObject({
    kind: z.literal('interim'),
    text: z.string().max(DICTATION_TEXT_MAX_LENGTH),
  }),
  z.strictObject({
    kind: z.literal('final'),
    text: z.string().max(DICTATION_TEXT_MAX_LENGTH),
  }),
  z.strictObject({
    kind: z.literal('failed'),
    reason: z.enum(['engine_failed', 'engine_stopped']),
  }),
]);
export type DictationSessionEvent = z.output<
  typeof DictationSessionEventSchema
>;

export const DictationSessionEventsParamsSchema = z.strictObject({
  sessionId: DictationSessionIdSchema,
  cursor: z.null().optional(),
});

export const DictationSessionAudioParamsSchema = z.strictObject({
  sessionId: DictationSessionIdSchema,
  pcm16: z
    .base64()
    .min(1)
    .max(Math.ceil(DICTATION_AUDIO_MAX_BYTES / 3) * 4),
});

export const DictationSessionFinishParamsSchema = z.strictObject({
  sessionId: DictationSessionIdSchema,
});

const common = {
  plane: 'core',
  domain: 'dictation',
  version: 1,
  placement: 'core-only',
  requiredGrants: [DICTATION_GRANTS.write],
  error: DictationSessionErrorSchema,
} as const;

export const DICTATION_SESSION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.dictation.session.audio': defineCanopyInstruction({
      ...common,
      idempotency: 'none',
      params: DictationSessionAudioParamsSchema,
      result: z.strictObject({}),
    }),
    'core.dictation.session.finish': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      params: DictationSessionFinishParamsSchema,
      result: z.strictObject({}),
    }),
  });

export const DICTATION_SESSION_STREAM_DEFINITIONS = defineCanopyStreamRegistry(
  'core',
  {
    'core.dictation.session.events': defineCanopyStream({
      ...common,
      idempotency: 'inherent',
      params: DictationSessionEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: DictationSessionEventSchema,
      end: CanopyStreamEndSchema,
    }),
  },
);

export const DICTATION_SESSION_OPERATIONS = [
  'core.dictation.session.events',
  'core.dictation.session.audio',
  'core.dictation.session.finish',
] as const;
