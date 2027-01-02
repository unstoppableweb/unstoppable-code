import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';
import { isSyntacticallyValidModelId } from '../../../models/model-id';
import {
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES,
  CoreModelHarnessSchema,
} from './harness-overrides';

export const CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT =
  'core.model.harnessAssignments.read' as const;

const MAX_MODELS = CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES;

const ModelIdSchema = z
  .string()
  .max(1_024)
  .refine(isSyntacticallyValidModelId, 'Expected a model id.');
const CatalogIdSchema = z.string().min(1).max(1_024);
const CatalogIdsSchema = z.array(CatalogIdSchema).max(MAX_MODELS);
const CatalogMapSchema = boundedRecord(
  z.record(CatalogIdSchema, CatalogIdSchema),
  MAX_MODELS,
);

export const CoreModelHarnessSourceSchema = z.enum([
  'claude-managed',
  'codex-managed',
  'cursor-managed',
  'copilot-managed',
  'antigravity-managed',
  'opencode-managed',
  'ai-gateway',
  'ollama',
]);

export const CoreModelHarnessCatalogFactsSchema = z.strictObject({
  claudeModels: CatalogIdsSchema,
  codexModels: CatalogIdsSchema,
  cursorModels: CatalogIdsSchema.optional(),
  copilotModels: CatalogIdsSchema.optional(),
  antigravityModels: CatalogIdsSchema.optional(),
  opencodeModels: CatalogIdsSchema.optional(),
  openCodeGatewayModels: CatalogIdsSchema.optional(),
  cursorModelMappings: CatalogMapSchema.optional(),
  aiGatewayModels: z
    .array(
      z.strictObject({
        id: CatalogIdSchema,
        recommendedHarness: CoreModelHarnessSchema,
      }),
    )
    .max(MAX_MODELS),
  ollamaModels: CatalogIdsSchema,
  modelAliases: CatalogMapSchema.optional(),
  agentBaseModels: CatalogMapSchema.optional(),
});
export type CoreModelHarnessCatalogFacts = z.output<
  typeof CoreModelHarnessCatalogFactsSchema
>;

const HarnessListSchema = z.array(CoreModelHarnessSchema).max(6);

export const CoreModelHarnessAssignmentSchema = z.strictObject({
  modelId: ModelIdSchema,
  source: CoreModelHarnessSourceSchema,
  harness: CoreModelHarnessSchema,
  defaultHarness: CoreModelHarnessSchema,
  configurable: z.boolean(),
  overridden: z.boolean(),
  availableHarnesses: HarnessListSchema.optional(),
  chatHarnesses: HarnessListSchema.optional(),
});

export const CoreModelHarnessAssignmentSnapshotSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  assignments: z.array(CoreModelHarnessAssignmentSchema).max(MAX_MODELS * 4),
});
export type CoreModelHarnessAssignmentSnapshot = z.output<
  typeof CoreModelHarnessAssignmentSnapshotSchema
>;

const HostInstanceIdSchema = z.string().min(1).max(128);
const EpochSchema = z.number().int().positive();

export const CoreModelHarnessAssignmentsStateSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({
      state: z.literal('ready'),
      hostInstanceId: HostInstanceIdSchema,
      epoch: EpochSchema,
      snapshot: CoreModelHarnessAssignmentSnapshotSchema,
      overrides: z.record(ModelIdSchema, CoreModelHarnessSchema),
    }),
    z.strictObject({ state: z.literal('catalogPending') }),
  ],
);
export type CoreModelHarnessAssignmentsState = z.output<
  typeof CoreModelHarnessAssignmentsStateSchema
>;
export type CoreModelHarnessAssignmentsReadyState = Extract<
  CoreModelHarnessAssignmentsState,
  { state: 'ready' }
>;
const ReadyStateSchema = CoreModelHarnessAssignmentsStateSchema.options[0];

export const CoreModelHarnessCatalogHostFactsPublishParamsSchema =
  z.strictObject({
    hostInstanceId: HostInstanceIdSchema,
    epoch: EpochSchema,
    revisionFloor: z.number().int().nonnegative(),
    catalog: CoreModelHarnessCatalogFactsSchema,
  });
export type CoreModelHarnessCatalogHostFactsPublishParams = z.output<
  typeof CoreModelHarnessCatalogHostFactsPublishParamsSchema
>;

export const CORE_MODEL_HARNESS_ASSIGNMENTS_ERROR_CODES = [
  'core.model.harnessAssignments.catalogPending',
  'core.model.harnessAssignments.invalidModelId',
  'core.model.harnessAssignments.unknownModel',
  'core.model.harnessAssignments.notConfigurable',
  'core.model.harnessAssignments.invalidHarness',
  'core.model.harnessOverrides.conflict',
  'core.model.harnessOverrides.unsupportedVersion',
  'core.model.harnessOverrides.unreadable',
] as const;
export type CoreModelHarnessAssignmentsErrorCode =
  (typeof CORE_MODEL_HARNESS_ASSIGNMENTS_ERROR_CODES)[number];

const changeError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_MODEL_HARNESS_ASSIGNMENTS_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});
const readError = inherentOperationErrorSchema([
  'core.model.harnessOverrides.unreadable',
]);

export const CoreModelHarnessSavedOverridesSchema = z.strictObject({
  overrides: z.record(ModelIdSchema, CoreModelHarnessSchema),
});
export type CoreModelHarnessSavedOverrides = z.output<
  typeof CoreModelHarnessSavedOverridesSchema
>;

export const CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.model.harnessAssignments.overrides.get': defineCanopyQuery({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT],
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreModelHarnessSavedOverridesSchema,
      error: readError,
    }),
  });

const changeParams = {
  modelId: ModelIdSchema,
  _meta: CanopyRequestMetadataSchema.optional(),
};

export const CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.model.harnessAssignments.set': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        ...changeParams,
        harness: CoreModelHarnessSchema,
      }),
      result: ReadyStateSchema,
      error: changeError,
    }),
    'core.model.harnessAssignments.reset': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      idempotency: 'none',
      params: z.strictObject(changeParams),
      result: ReadyStateSchema,
      error: changeError,
    }),
    'core.model.catalog.hostFacts.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      idempotency: 'inherent',
      params: CoreModelHarnessCatalogHostFactsPublishParamsSchema.extend({
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: ReadyStateSchema,
      error: readError,
    }),
  });

export const CoreModelHarnessAssignmentsEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export const CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.model.harnessAssignments.events': defineCanopyStream({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      idempotency: 'inherent',
      params: CoreModelHarnessAssignmentsEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreModelHarnessAssignmentsStateSchema,
      end: CanopyStreamEndSchema.extend({ error: readError.nullable() }),
      error: readError,
    }),
  });

export const CORE_MODEL_HARNESS_ASSIGNMENTS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS),
];
