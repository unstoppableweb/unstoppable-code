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
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import type { ChatTabPluginSelections } from '../../../plugins/selections';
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

/*
 * A pipeline's saved plugin collection preferences (CAN-9910), the
 * `plugin_collections` field of the same file. Requests carry the shape the
 * store's normalizer produces; answers carry whatever the store kept, with
 * the same closed shape but no size bounds.
 */

/** The most collections one request map names. */
export const PIPELINE_PLUGIN_COLLECTION_MAX = 1024;
/** The most items one selection list in a request holds. */
export const PIPELINE_PLUGIN_SELECTION_ITEMS_MAX = 1024;

/** One collection's preference (`PipelinePluginCollectionPreference`). */
export interface PipelinePluginCollectionPreferenceShape {
  disabledDefaultKeys: string[];
  extraSelections: ChatTabPluginSelections;
}

const pluginCollectionShapes = (
  bounded: boolean,
): z.ZodType<PipelinePluginCollectionPreferenceShape> => {
  const text = bounded ? z.string().max(4096) : z.string();
  const list = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
    bounded
      ? z.array(item).max(PIPELINE_PLUGIN_SELECTION_ITEMS_MAX)
      : z.array(item);
  const selections = z.strictObject({
    unresolvedCapabilities: list(
      z.strictObject({
        kind: z.enum(['plugin', 'mcp', 'skill']),
        sourceId: text,
        catalogId: text,
        name: text,
      }),
    ).optional(),
    collectionIds: list(text),
    skillRefs: list(
      z.strictObject({
        sourceId: text,
        skillName: text,
        owner: SelectionRefOwnerSchema.optional(),
      }),
    ),
    pluginRefs: list(
      z.strictObject({
        marketplaceId: text,
        pluginName: text,
        owner: SelectionRefOwnerSchema.optional(),
      }),
    ),
    mcpServerRefs: list(
      z.strictObject({
        serverId: text,
        configId: text,
        owner: SelectionRefOwnerSchema.optional(),
      }),
    ).optional(),
    mcpHttpAuthPreferences: list(
      z.strictObject({
        target: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('standalone'),
            serverId: text,
            configId: text,
          }),
          z.strictObject({
            kind: z.literal('plugin'),
            marketplaceId: text,
            pluginName: text,
            serverName: text,
          }),
        ]),
        handler: z.enum(['canopy', 'provider', 'account']),
      }),
    ).optional(),
  });
  return z.strictObject({
    disabledDefaultKeys: list(text),
    extraSelections: selections,
  });
};

/** A request's preference for one collection, as the store normalizes it. */
export const PipelinePluginCollectionPreferenceSchema =
  pluginCollectionShapes(true);
/** A stored preference, unbounded: the answer carries what the store kept. */
export const PipelineStoredPluginCollectionPreferenceSchema =
  pluginCollectionShapes(false);

const RESERVED_PLUGIN_COLLECTION_IDS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
/** Prototype keys that cannot name a plugin collection after trimming. */
export const isReservedPipelinePluginCollectionId = (id: string): boolean =>
  RESERVED_PLUGIN_COLLECTION_IDS.has(id.trim());
const CollectionIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/\S/)
  .refine(
    (id) => !isReservedPipelinePluginCollectionId(id),
    'Reserved plugin collection ID is not allowed.',
  );
const PluginCollectionMapSchema = boundedRecord(
  z.record(CollectionIdSchema, PipelinePluginCollectionPreferenceSchema),
  PIPELINE_PLUGIN_COLLECTION_MAX,
);
const StoredPluginCollectionMapSchema = z.record(
  z.string(),
  PipelineStoredPluginCollectionPreferenceSchema,
);

export const PipelinePluginCollectionsSetParamsSchema = z.strictObject({
  locator: PipelinePreferenceLocatorSchema.optional(),
  preferences: PluginCollectionMapSchema,
  /** The stored preferences the caller started from: a compare-and-set base. */
  base: PluginCollectionMapSchema.optional(),
});

export const PipelinePluginCollectionsSetResultSchema = z.discriminatedUnion(
  'ok',
  [
    z.strictObject({
      ok: z.literal(true),
      preferences: StoredPluginCollectionMapSchema,
      /** Another writer changed the field since `base`; changes were merged. */
      merged: z.boolean(),
    }),
    z.strictObject({
      ok: z.literal(false),
      reason: z.literal('missing-locator'),
    }),
  ],
);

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
    'core.pipeline.preferences.pluginCollections.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'pipeline',
      version: 1,
      placement: 'core-only',
      params: PipelinePluginCollectionsSetParamsSchema,
      result: PipelinePluginCollectionsSetResultSchema,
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
export type PipelinePluginCollectionsSetParams = z.output<
  typeof PipelinePluginCollectionsSetParamsSchema
>;
export type PipelinePluginCollectionsSetResult = z.output<
  typeof PipelinePluginCollectionsSetResultSchema
>;
