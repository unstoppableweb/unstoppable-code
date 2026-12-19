import { z } from 'zod';

import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CANOPY_OUTCOME_UNKNOWN_CODE } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

/*
 * A pipeline's saved model alias choices (CAN-9910 P1a), kept in
 * `<data>/pipeline-plugin-preferences.json`. core-daemon serves them to the
 * launching desktop's proven peer alone, under their own grants.
 */

export const PIPELINE_PREFERENCE_GRANTS = {
  read: 'core.pipeline.preferences.read',
  write: 'core.pipeline.preferences.write',
} as const;

/** The most aliases one request map names: far above any pipeline's count. */
export const PIPELINE_MODEL_ALIAS_MAX = 1024;

const LocatorValueSchema = z.string().min(1).max(4096);

/** Which pipeline the choices belong to (`PipelinePreferenceLocator`). */
export const PipelinePreferenceLocatorSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('stored'),
    source: z.enum(['bundled', 'user', 'curated']),
    value: LocatorValueSchema,
    contentHash: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({ type: z.literal('file'), value: LocatorValueSchema }),
  z.strictObject({ type: z.literal('shared'), value: LocatorValueSchema }),
]);

const AliasTextSchema = z.string().max(4096);

/** A request's choice, or `reset` to remove the alias's stored choice. */
export const PipelineModelAliasChoiceSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('inline'),
    // A blank base would silently drop the alias's saved choice.
    base: AliasTextSchema.regex(/\S/),
    instructions: z.string().max(1_048_576).optional(),
    plugin_collection_id: AliasTextSchema.regex(/\S/).optional(),
  }),
  z.strictObject({
    mode: z.literal('agent'),
    // A blank id would silently drop the alias's saved choice too.
    agent_id: AliasTextSchema.regex(/\S/),
    base: AliasTextSchema.optional(),
  }),
  z.strictObject({ mode: z.literal('reset') }),
]);

/** A stored choice, unbounded: the answer carries what the store kept. */
export const PipelineStoredModelAliasSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('inline'),
    base: z.string(),
    instructions: z.string().optional(),
    plugin_collection_id: z.string().optional(),
  }),
  z.strictObject({
    mode: z.literal('agent'),
    agent_id: z.string(),
    base: z.string().optional(),
  }),
]);

const AliasIdSchema = z.string().min(1).max(256).regex(/\S/);
const ChoiceMapSchema = boundedRecord(
  z.record(AliasIdSchema, PipelineModelAliasChoiceSchema),
  PIPELINE_MODEL_ALIAS_MAX,
);
const StoredMapSchema = z.record(z.string(), PipelineStoredModelAliasSchema);

export const PipelineModelAliasesGetParamsSchema = z.strictObject({
  locator: PipelinePreferenceLocatorSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const PipelineModelAliasesGetResultSchema = z.strictObject({
  preferences: StoredMapSchema,
});

export const PipelineModelAliasesSetParamsSchema = z.strictObject({
  locator: PipelinePreferenceLocatorSchema.optional(),
  preferences: ChoiceMapSchema,
  /** When non-empty, only these aliases are kept in the saved field. */
  aliasIds: z.array(AliasIdSchema).max(PIPELINE_MODEL_ALIAS_MAX).optional(),
  /** Submitted values paired with a legacy reset that cannot fit in the map. */
  explicitAliasIds: z
    .array(AliasIdSchema)
    .max(PIPELINE_MODEL_ALIAS_MAX)
    .optional(),
  /** The stored choices the caller started from: a compare-and-set base. */
  base: ChoiceMapSchema.optional(),
});

export const PipelineModelAliasesSetResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    preferences: StoredMapSchema,
    /** Another writer changed the field since `base`; changes were merged. */
    merged: z.boolean(),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.literal('missing-locator'),
  }),
]);

export const PIPELINE_PREFERENCE_ERROR_CODES = [
  'core.pipeline.callerRefused',
  'core.pipeline.preferences.writeRefused',
] as const;

export const PIPELINE_PREFERENCE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pipeline.preferences.modelAliases.get': defineCanopyQuery({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineModelAliasesGetParamsSchema,
      result: PipelineModelAliasesGetResultSchema,
      error: inherentOperationErrorSchema(PIPELINE_PREFERENCE_ERROR_CODES),
      idempotency: 'inherent',
      requiredGrants: [PIPELINE_PREFERENCE_GRANTS.read],
    }),
  },
);

export const PIPELINE_PREFERENCE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.preferences.modelAliases.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelineModelAliasesSetParamsSchema,
      result: PipelineModelAliasesSetResultSchema,
      error: keyedOperationErrorSchema([
        ...PIPELINE_PREFERENCE_ERROR_CODES,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
      idempotency: 'keyed',
      requiredGrants: [PIPELINE_PREFERENCE_GRANTS.write],
    }),
  });

export type PipelineModelAliasesGetResult = z.output<
  typeof PipelineModelAliasesGetResultSchema
>;
export type PipelineModelAliasesSetParams = z.output<
  typeof PipelineModelAliasesSetParamsSchema
>;
