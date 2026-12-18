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

// ---------------------------------------------------------------------------
// Model harness assignments on the core (CAN-9905, model catalog CAN-5092).
//
// The core runs the assignment policy: which harness each model runs on, from
// the saved overrides it writes (`core.model.harnessOverrides`) and the model
// catalog. Until the core discovers models itself, Electron main publishes its
// live catalog as host facts (`core.model.catalog.hostFacts.publish`); the
// core answers `catalogPending` until the first publish after it starts.
// Electron main follows the snapshots and keeps its in-process copy for its
// readers, but no longer computes it while the core answers.
//
// The grant is the overrides grant: only Electron main's own session holds it.
//
// CAN-4706: the desktop CLI reads the saved overrides with
// `core.model.harnessAssignments.overrides.get` under its own read-only grant
// and builds its snapshot over its own catalog. It never publishes a catalog:
// the core holds one host's facts, and they are Electron main's.
// ---------------------------------------------------------------------------

/** Read-only: every caller but a renderer window holds it, the desktop CLI included. */
export const CORE_MODEL_HARNESS_ASSIGNMENTS_READ_GRANT =
  'core.model.harnessAssignments.read' as const;

const MAX_MODELS = CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES;

const ModelIdSchema = z
  .string()
  .max(1_024)
  .refine(isSyntacticallyValidModelId, 'Expected a model id.');
/** Catalog lists are copied as main holds them; the policy checks the ids. */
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

/** The policy's catalog projection (execution-engine `ModelHarnessCatalog`). */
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

/** Which host's catalog a snapshot was computed from, and its publish epoch. */
const HostInstanceIdSchema = z.string().min(1).max(128);
const EpochSchema = z.number().int().positive();

/**
 * `ready`: the snapshot over the latest host facts and the saved overrides
 * (`overrides`, normalized over the catalog aliases). A file from a newer app
 * version reads as no overrides, as Electron main always read it; only a
 * change refuses it. `catalogPending`: no host has published facts since the
 * core started.
 */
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
    /** One per Electron main process; a new one replaces any older facts. */
    hostInstanceId: HostInstanceIdSchema,
    /** Raised by the host on each publish; an older epoch is ignored. */
    epoch: EpochSchema,
    /** The host's newest revision, so revisions never go back after a restart. */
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
  // File outcomes keep the overrides store's codes and words.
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

/**
 * The saved overrides as stored, uncapped as the file has always been; a file
 * from a newer app version reads as none. The caller normalizes them over its
 * own catalog aliases.
 */
export const CoreModelHarnessSavedOverridesSchema = z.strictObject({
  overrides: z.record(ModelIdSchema, CoreModelHarnessSchema),
});
export type CoreModelHarnessSavedOverrides = z.output<
  typeof CoreModelHarnessSavedOverridesSchema
>;

export const CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    // Reads the file and nothing else: no catalog, no policy, no write.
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
    // The policy and the overrides compare-and-swap run together under the
    // core's queue; another writer's change is read again, three times.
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
    // Main's live catalog, until the core discovers models itself.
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
    // Live only: opens with the current state, then one item per new
    // revision or publish. A reattach gets the current state again.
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

/** Every operation the daemon serves for model harness assignments. */
export const CORE_MODEL_HARNESS_ASSIGNMENTS_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS),
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS),
];
