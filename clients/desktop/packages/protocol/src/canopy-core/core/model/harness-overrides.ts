import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import { isSyntacticallyValidModelId } from '../../../models/model-id';

export const CORE_MODEL_HARNESS_OVERRIDES_GRANT =
  'core.model.harnessOverrides' as const;

export const CORE_MODEL_HARNESS_OVERRIDES_VERSION = 1 as const;

export const CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES = 16_384;

export const CoreModelHarnessSchema = z.enum([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
]);
export type CoreModelHarness = z.output<typeof CoreModelHarnessSchema>;

export const CoreModelHarnessOverridesHashSchema = z.union([
  z.literal('absent'),
  z.string().regex(/^[0-9a-f]{64}$/),
]);

const ModelIdKeySchema = z
  .string()
  .refine(isSyntacticallyValidModelId, 'Expected a model id.');

const CoreModelHarnessOverridesReadSchema = z.record(
  ModelIdKeySchema,
  CoreModelHarnessSchema,
);

export const CoreModelHarnessOverridesSchema = boundedRecord(
  z.record(ModelIdKeySchema, CoreModelHarnessSchema),
  CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES,
);
export type CoreModelHarnessOverrides = z.output<
  typeof CoreModelHarnessOverridesSchema
>;

export const CoreModelHarnessOverridesGetResultSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({
      state: z.literal('ok'),
      hash: CoreModelHarnessOverridesHashSchema,
      overrides: CoreModelHarnessOverridesReadSchema,
      cleanup: z.boolean(),
    }),
    z.strictObject({
      state: z.literal('unsupportedVersion'),
      version: z.number().int().positive(),
    }),
  ],
);
export type CoreModelHarnessOverridesGetResult = z.output<
  typeof CoreModelHarnessOverridesGetResultSchema
>;

export const CoreModelHarnessOverridesReplaceParamsSchema = z.strictObject({
  expectedHash: CoreModelHarnessOverridesHashSchema,
  overrides: CoreModelHarnessOverridesSchema,
});
export type CoreModelHarnessOverridesReplaceParams = z.output<
  typeof CoreModelHarnessOverridesReplaceParamsSchema
>;

export const CoreModelHarnessOverridesReplaceResultSchema = z.strictObject({
  hash: CoreModelHarnessOverridesHashSchema,
});
export type CoreModelHarnessOverridesReplaceResult = z.output<
  typeof CoreModelHarnessOverridesReplaceResultSchema
>;

export const CORE_MODEL_HARNESS_OVERRIDES_ERROR_CODES = [
  'core.model.harnessOverrides.conflict',
  'core.model.harnessOverrides.unsupportedVersion',
  'core.model.harnessOverrides.unreadable',
] as const;
export type CoreModelHarnessOverridesErrorCode =
  (typeof CORE_MODEL_HARNESS_OVERRIDES_ERROR_CODES)[number];
