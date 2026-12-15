import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { boundedRecord } from '../../bounded-record';
import { inherentOperationErrorSchema } from '../shared';
import { isSyntacticallyValidModelId } from '../../../models/model-id';

// ---------------------------------------------------------------------------
// Model harness overrides on the core (CAN-9905).
//
// The core is the one writer of `<data>/model-harness-overrides.json`, the
// harness a user picked for each model. It stores the overrides document and
// nothing else: it checks that each entry is a well-formed model id mapped to
// a known harness, and it replaces the whole document only when the caller
// saw the current file (compare-and-swap on the file's content hash).
//
// The caller (Electron main) keeps the assignment policy, because it needs
// the live model catalog only main has (Cursor and Ollama discovery, gateway
// routes, OpenCode availability) and the organization's gateway rule. Main
// reads the document, works out the next overrides with that policy, and
// sends the result with the hash it read. When another writer changed the
// file in between, the core refuses with `conflict`; main reads again and
// recomputes.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_MODEL_HARNESS_OVERRIDES_GRANT =
  'core.model.harnessOverrides' as const;

/** The overrides document version the core reads and writes. */
export const CORE_MODEL_HARNESS_OVERRIDES_VERSION = 1 as const;

/**
 * Most overrides one replace may send. The desktop store never capped the
 * file, so a read is not capped: an existing larger file still reads, and a
 * save stays possible far beyond any real model catalog.
 */
export const CORE_MODEL_HARNESS_OVERRIDES_MAX_ENTRIES = 16_384;

/** The harnesses a stored override may name (execution-engine `isModelHarness`). */
export const CoreModelHarnessSchema = z.enum([
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
  'opencode',
]);
export type CoreModelHarness = z.output<typeof CoreModelHarnessSchema>;

/** The SHA-256 hex digest of the file's bytes, or `absent` when there is no file. */
export const CoreModelHarnessOverridesHashSchema = z.union([
  z.literal('absent'),
  z.string().regex(/^[0-9a-f]{64}$/),
]);

const ModelIdKeySchema = z
  .string()
  .refine(isSyntacticallyValidModelId, 'Expected a model id.');

/** Stored overrides as read; uncapped, as the file has always been. */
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

/**
 * What the file holds. `overrides` are the stored entries the core could
 * read; entries that are not a model id mapped to a known harness are left
 * out and `cleanup` is set, so the caller's next save drops them from disk.
 * A file from a newer app version reads as `unsupportedVersion` with no
 * overrides; the core never writes over it.
 */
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
  /** The hash `get` returned; the core writes only while the file still has it. */
  expectedHash: CoreModelHarnessOverridesHashSchema,
  overrides: CoreModelHarnessOverridesSchema,
});
export type CoreModelHarnessOverridesReplaceParams = z.output<
  typeof CoreModelHarnessOverridesReplaceParamsSchema
>;

export const CoreModelHarnessOverridesReplaceResultSchema = z.strictObject({
  /** The hash of the file the core wrote. */
  hash: CoreModelHarnessOverridesHashSchema,
});
export type CoreModelHarnessOverridesReplaceResult = z.output<
  typeof CoreModelHarnessOverridesReplaceResultSchema
>;

/** Operation codes the overrides operations refuse with. */
export const CORE_MODEL_HARNESS_OVERRIDES_ERROR_CODES = [
  'core.model.harnessOverrides.conflict',
  'core.model.harnessOverrides.unsupportedVersion',
  'core.model.harnessOverrides.unreadable',
] as const;
export type CoreModelHarnessOverridesErrorCode =
  (typeof CORE_MODEL_HARNESS_OVERRIDES_ERROR_CODES)[number];

const replaceError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_MODEL_HARNESS_OVERRIDES_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_MODEL_HARNESS_OVERRIDES_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    // Reads the file and writes nothing; a damaged file reads as empty with
    // `cleanup`, and the next replace sets it aside.
    'core.model.harnessOverrides.get': defineCanopyQuery({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreModelHarnessOverridesGetResultSchema,
      error: inherentOperationErrorSchema([
        'core.model.harnessOverrides.unreadable',
      ]),
    }),
  });

export const CORE_MODEL_HARNESS_OVERRIDES_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Compare-and-swap: a lost reply is never replayed; the caller reads the
    // file again and its hash tells whether the write landed.
    'core.model.harnessOverrides.replace': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
      params: CoreModelHarnessOverridesReplaceParamsSchema.extend({
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreModelHarnessOverridesReplaceResultSchema,
      error: replaceError,
    }),
  });

/** Every operation the daemon serves for model harness overrides. */
export const CORE_MODEL_HARNESS_OVERRIDES_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_MODEL_HARNESS_OVERRIDES_QUERY_DEFINITIONS),
  ...Object.keys(CORE_MODEL_HARNESS_OVERRIDES_INSTRUCTION_DEFINITIONS),
];
