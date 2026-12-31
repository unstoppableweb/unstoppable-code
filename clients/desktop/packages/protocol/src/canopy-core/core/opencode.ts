import { z } from 'zod';
import { THINKING_LEVELS } from '../../thinking';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../definitions';
import { CanopyErrorPayloadSchema } from '../errors';
import { inherentOperationErrorSchema } from './shared';

export const CORE_OPENCODE_GRANT = 'core.opencode.connection' as const;

export const CORE_OPENCODE_ERROR_CODES = [
  'core.opencode.setupRunning',
  'core.opencode.setupNotCurrent',
  'core.opencode.cancelled',
  'core.opencode.failed',
] as const;
export type CoreOpenCodeErrorCode = (typeof CORE_OPENCODE_ERROR_CODES)[number];

export const CORE_OPENCODE_SETUP_TIMEOUT_MS = 10 * 60_000;

const OPERATION_ID = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export const CoreOpenCodeStatusResultSchema = z.strictObject({
  enabled: z.boolean(),
  setupRunning: z.boolean(),
});

const isoInstant = z.iso.datetime({ offset: true });

export const CoreOpenCodeModelEntrySchema = z.strictObject({
  id: z.string().min(1).max(512),
  rawModelId: z.string().min(1).max(512),
  label: z.string().min(1).max(256),
  contextWindow: z.number().int().positive().optional(),
  supportsVision: z.boolean(),
  supportedThinkingLevels: z.array(z.enum(THINKING_LEVELS)).max(16),
});
export type CoreOpenCodeModelEntry = z.output<
  typeof CoreOpenCodeModelEntrySchema
>;

const CoreOpenCodeUsageWindowSchema = z.strictObject({
  id: z.enum(['rolling', 'weekly', 'monthly']),
  percent: z.number().finite().min(0).max(100),
  resetsAt: isoInstant,
});

const CoreOpenCodeAccountUsageSchema = z.union([
  z.strictObject({
    status: z.enum([
      'unsupported',
      'not-selected',
      'sign-in-required',
      'unavailable',
    ]),
  }),
  z.strictObject({
    status: z.literal('ready'),
    plan: z.literal('OpenCode Go'),
    checkedAt: isoInstant,
    windows: z.array(CoreOpenCodeUsageWindowSchema).length(3),
  }),
]);

const CoreOpenCodeAccountSchema = z.strictObject({
  label: z.string().max(320),
  method: z.enum(['key', 'oauth', 'external', 'env']),
  selected: z.boolean(),
  needsSignIn: z.boolean(),
  usage: CoreOpenCodeAccountUsageSchema.optional(),
});

const CoreOpenCodeAccountProviderSchema = z.strictObject({
  id: z.string().min(1).max(320),
  name: z.string().max(320),
  accounts: z.array(CoreOpenCodeAccountSchema).max(50),
});

export const CoreOpenCodeAccountSnapshotSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ready'),
      updatedAt: isoInstant,
      providers: z.array(CoreOpenCodeAccountProviderSchema).max(50),
    }),
    z.strictObject({
      status: z.literal('unavailable'),
      updatedAt: isoInstant,
      providers: z.array(CoreOpenCodeAccountProviderSchema).max(0),
    }),
  ],
);
export type CoreOpenCodeAccountSnapshot = z.output<
  typeof CoreOpenCodeAccountSnapshotSchema
>;

export const CoreOpenCodeModelsResultSchema = z.strictObject({
  models: z.array(CoreOpenCodeModelEntrySchema).max(5000),
  accounts: CoreOpenCodeAccountSnapshotSchema.optional(),
});
export type CoreOpenCodeModelsResult = z.output<
  typeof CoreOpenCodeModelsResultSchema
>;

const openCodeError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_OPENCODE_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_OPENCODE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.opencode.connection.status.get': defineCanopyQuery({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreOpenCodeStatusResultSchema,
      error: inherentOperationErrorSchema(['core.opencode.failed']),
    }),
    'core.opencode.connection.models.list': defineCanopyQuery({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        refresh: z.boolean().optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreOpenCodeModelsResultSchema,
      error: inherentOperationErrorSchema([
        'core.opencode.cancelled',
        'core.opencode.failed',
      ]),
    }),
  },
);

export const CORE_OPENCODE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.opencode.connection.connect': defineCanopyInstruction({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        operationId: OPERATION_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ enabled: z.boolean() }),
      error: openCodeError,
    }),
    'core.opencode.connection.enable': defineCanopyInstruction({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        operationId: OPERATION_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ enabled: z.boolean() }),
      error: openCodeError,
    }),
    'core.opencode.connection.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        operationId: OPERATION_ID.optional(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ cancelled: z.boolean() }),
      error: openCodeError,
    }),
    'core.opencode.connection.disconnect': defineCanopyInstruction({
      plane: 'core',
      domain: 'opencode',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_OPENCODE_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ wasEnabled: z.boolean() }),
      error: openCodeError,
    }),
  });

export const CORE_OPENCODE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_OPENCODE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_OPENCODE_INSTRUCTION_DEFINITIONS),
];

export type CoreOpenCodeQueryName =
  keyof typeof CORE_OPENCODE_QUERY_DEFINITIONS;
export type CoreOpenCodeInstructionName =
  keyof typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS;
export type CoreOpenCodeQueryParams<K extends CoreOpenCodeQueryName> = z.input<
  (typeof CORE_OPENCODE_QUERY_DEFINITIONS)[K]['params']
>;
export type CoreOpenCodeQueryResult<K extends CoreOpenCodeQueryName> = z.output<
  (typeof CORE_OPENCODE_QUERY_DEFINITIONS)[K]['result']
>;
export type CoreOpenCodeInstructionParams<
  K extends CoreOpenCodeInstructionName,
> = z.input<(typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS)[K]['params']>;
export type CoreOpenCodeInstructionResult<
  K extends CoreOpenCodeInstructionName,
> = z.output<(typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS)[K]['result']>;
