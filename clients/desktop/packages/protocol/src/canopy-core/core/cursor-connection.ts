import { z } from 'zod';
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
import { CanopyErrorPayloadSchema, type CanopyErrorPayload } from '../errors';
import { inherentOperationErrorSchema } from './shared';

export const CORE_CURSOR_CONNECTION_GRANT = 'core.cursor.connection' as const;

export const CORE_CURSOR_CONNECTION_ERROR_CODES = [
  'core.cursor.connection.busy',
  'core.cursor.connection.cancelled',
  'core.cursor.connection.notReserved',
  'core.cursor.connection.failed',
] as const;
export type CoreCursorConnectionErrorCode =
  (typeof CORE_CURSOR_CONNECTION_ERROR_CODES)[number];

const SETUP_ID = z.string().min(1).max(128);

export const CoreCursorConnectionStatusSchema = z.strictObject({
  enabled: z.boolean(),
  setupActive: z.boolean(),
});
export type CoreCursorConnectionStatus = z.output<
  typeof CoreCursorConnectionStatusSchema
>;

export const CoreCursorRuntimeStatusSchema = z.strictObject({
  supported: z.boolean(),
  installed: z.boolean(),
  enabled: z.boolean(),
  setupActive: z.boolean(),
  version: z.string().min(1).max(64),
  phase: z.enum(['idle', 'connected']),
  archiveBytes: z.number().int().nonnegative().optional(),
});
export type CoreCursorRuntimeStatus = z.output<
  typeof CoreCursorRuntimeStatusSchema
>;

export const CoreCursorAccountSchema = z.strictObject({
  email: z.string().max(254),
});
export type CoreCursorAccount = z.output<typeof CoreCursorAccountSchema>;

export const CoreCursorAccountResultSchema = z.strictObject({
  account: CoreCursorAccountSchema.nullable(),
});
export type CoreCursorAccountResult = z.output<
  typeof CoreCursorAccountResultSchema
>;

export const CoreCursorSetupReserveResultSchema = z.strictObject({
  setupId: SETUP_ID,
  enabled: z.boolean(),
  setupActive: z.boolean(),
});
export type CoreCursorSetupReserveResult = z.output<
  typeof CoreCursorSetupReserveResultSchema
>;

export const CoreCursorAccountChangeReserveResultSchema = z.strictObject({
  changeId: SETUP_ID,
  setupActive: z.boolean(),
});
export type CoreCursorAccountChangeReserveResult = z.output<
  typeof CoreCursorAccountChangeReserveResultSchema
>;

const cursorError = <
  const Codes extends readonly [
    CoreCursorConnectionErrorCode,
    ...CoreCursorConnectionErrorCode[],
  ],
>(
  codes: Codes,
): z.ZodType<CanopyErrorPayload> =>
  CanopyErrorPayloadSchema.extend({
    code: z.enum(codes).optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  });
const cursorQueryError = inherentOperationErrorSchema([
  'core.cursor.connection.failed',
]);
const cursorAccountQueryError = inherentOperationErrorSchema([
  'core.cursor.connection.busy',
  'core.cursor.connection.failed',
]);

export const CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.cursor.connection.runtimeStatus.get': defineCanopyQuery({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreCursorRuntimeStatusSchema,
      error: cursorQueryError,
    }),
    'core.cursor.connection.account.get': defineCanopyQuery({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreCursorAccountResultSchema,
      error: cursorAccountQueryError,
    }),
  });

export const CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.cursor.connection.setup.reserve': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        setupId: SETUP_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreCursorSetupReserveResultSchema,
      error: cursorError([
        'core.cursor.connection.busy',
        'core.cursor.connection.cancelled',
        'core.cursor.connection.failed',
      ]),
    }),
    'core.cursor.connection.enable': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        setupId: SETUP_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreCursorConnectionStatusSchema,
      error: cursorError(CORE_CURSOR_CONNECTION_ERROR_CODES),
    }),
    'core.cursor.connection.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        setupId: SETUP_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({}),
      error: cursorError(['core.cursor.connection.failed']),
    }),
    'core.cursor.connection.accountChange.reserve': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        changeId: SETUP_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreCursorAccountChangeReserveResultSchema,
      error: cursorError([
        'core.cursor.connection.busy',
        'core.cursor.connection.cancelled',
        'core.cursor.connection.failed',
      ]),
    }),
    'core.cursor.connection.accountChange.release': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        changeId: SETUP_ID,
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({}),
      error: cursorError(['core.cursor.connection.failed']),
    }),
    'core.cursor.connection.disconnect': defineCanopyInstruction({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreCursorConnectionStatusSchema,
      error: cursorError([
        'core.cursor.connection.busy',
        'core.cursor.connection.failed',
      ]),
    }),
  });

export const CORE_CURSOR_CONNECTION_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS),
];

export type CoreCursorConnectionQueryName =
  keyof typeof CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS;
export type CoreCursorConnectionInstructionName =
  keyof typeof CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS;
export type CoreCursorConnectionQueryParams<
  K extends CoreCursorConnectionQueryName,
> = z.output<(typeof CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS)[K]['params']>;
export type CoreCursorConnectionQueryResult<
  K extends CoreCursorConnectionQueryName,
> = z.output<(typeof CORE_CURSOR_CONNECTION_QUERY_DEFINITIONS)[K]['result']>;
export type CoreCursorConnectionInstructionParams<
  K extends CoreCursorConnectionInstructionName,
> = z.input<
  (typeof CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS)[K]['params']
>;
export type CoreCursorConnectionInstructionResult<
  K extends CoreCursorConnectionInstructionName,
> = z.output<
  (typeof CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS)[K]['result']
>;
