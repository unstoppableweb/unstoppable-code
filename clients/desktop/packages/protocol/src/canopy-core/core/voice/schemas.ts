import { z } from 'zod';
import { VOICE_ID_PATTERN } from '../../../preferences/constants';
import {
  DictationModelFailureSchema,
  DictationModelIdSchema,
  DictationModelProgressSchema,
  DictationModelStateSchema,
  SpeechModelProxiesSchema,
} from '../dictation/schemas';

export const VoiceIdSchema = z.string().regex(VOICE_ID_PATTERN);

export const VoiceChoiceSchema = z.strictObject({
  id: VoiceIdSchema,
  label: z.string().min(1).max(64),
});
export type VoiceChoice = z.output<typeof VoiceChoiceSchema>;

export const VoiceModelSchema = z.strictObject({
  id: DictationModelIdSchema,
  displayName: z.string().min(1).max(128),
  language: z.string().min(2).max(35),
  sizeBytes: z.number().int().min(0),
  license: z.string().min(1).max(64),
  voices: z.array(VoiceChoiceSchema).min(1).max(32),
});
export type VoiceModel = z.output<typeof VoiceModelSchema>;

export const VoiceModelStatusSchema = z.strictObject({
  state: DictationModelStateSchema,
  model: VoiceModelSchema.nullable(),
  progress: DictationModelProgressSchema.nullable(),
  failure: DictationModelFailureSchema.nullable(),
  sourceConfigured: z.boolean(),
  extraFilesStored: z.boolean(),
  revision: z.number().int().min(0),
});
export type VoiceModelStatus = z.output<typeof VoiceModelStatusSchema>;

export const VoiceModelStatusGetParamsSchema = z.strictObject({});

export const VoiceSpeechAvailabilityGetParamsSchema = z.strictObject({});

export const VoiceSpeechAvailabilitySchema = z.strictObject({
  available: z.boolean(),
});

export const VoiceModelInstallParamsSchema = z.strictObject({
  proxies: SpeechModelProxiesSchema.optional(),
});

export const VoiceModelInstallCancelParamsSchema = z.strictObject({});

export const VoiceModelRemoveParamsSchema = z.strictObject({});
