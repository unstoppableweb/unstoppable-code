import { z } from 'zod';
import { VOICE_ID_PATTERN } from '../../../preferences/constants';
import {
  DictationModelFailureSchema,
  DictationModelIdSchema,
  DictationModelProgressSchema,
  DictationModelStateSchema,
} from '../dictation/schemas';

/**
 * `core.voice.*`: the synthesis model desktop voice features speak with
 * (read aloud now, voice mode next). It joins the recognition model in the
 * speech model store `core.dictation.*` manages, downloads on first use and
 * is verified file by file. No host path crosses this wire.
 */

/** A Kokoro voice id, such as `af_heart`. Never a path. */
export const VoiceIdSchema = z.string().regex(VOICE_ID_PATTERN);

export const VoiceChoiceSchema = z.strictObject({
  id: VoiceIdSchema,
  /** The voice's name as Settings shows it, such as `Heart`. */
  label: z.string().min(1).max(64),
});
export type VoiceChoice = z.output<typeof VoiceChoiceSchema>;

export const VoiceModelSchema = z.strictObject({
  id: DictationModelIdSchema,
  /** The model's name as Settings shows it, such as `English voices`. */
  displayName: z.string().min(1).max(128),
  /** BCP 47 language tag. */
  language: z.string().min(2).max(35),
  /** The download size: the sum of every file's size. */
  sizeBytes: z.number().int().min(0),
  /** SPDX license expression for the model's files, such as `Apache-2.0`. */
  license: z.string().min(1).max(64),
  /** The voices the model installs, the default first. */
  voices: z.array(VoiceChoiceSchema).min(1).max(32),
});
export type VoiceModel = z.output<typeof VoiceModelSchema>;

/**
 * As `core.dictation.model.status.get` reports its model: `unsupported`
 * while this host offers no voice features, then
 * `notInstalled`, `downloading`, `verifying`, `installed` or `failed`.
 */
export const VoiceModelStatusSchema = z.strictObject({
  state: DictationModelStateSchema,
  /** The model this build uses; null when `unsupported`. */
  model: VoiceModelSchema.nullable(),
  /** While `downloading` or `verifying`; null otherwise. */
  progress: DictationModelProgressSchema.nullable(),
  /** The last failure while `failed`; null otherwise. */
  failure: DictationModelFailureSchema.nullable(),
  /** Whether this build has a download location for the model. */
  sourceConfigured: z.boolean(),
  /**
   * Whether synthesis files other than this model's verified install are on
   * disk: an older version, or a partial download. Removing deletes them.
   */
  extraFilesStored: z.boolean(),
  /** Counts every change to the status. */
  revision: z.number().int().min(0),
});
export type VoiceModelStatus = z.output<typeof VoiceModelStatusSchema>;

export const VoiceModelStatusGetParamsSchema = z.strictObject({});

export const VoiceSpeechAvailabilityGetParamsSchema = z.strictObject({});

export const VoiceSpeechAvailabilitySchema = z.strictObject({
  available: z.boolean(),
});

/**
 * Someone asked for the model: a first read aloud, or Download in
 * Settings. It downloads unless it's installed or already downloading.
 */
export const VoiceModelInstallParamsSchema = z.strictObject({});

export const VoiceModelInstallCancelParamsSchema = z.strictObject({});

export const VoiceModelRemoveParamsSchema = z.strictObject({});
