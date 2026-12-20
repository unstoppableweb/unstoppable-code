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

// ---------------------------------------------------------------------------
// The Cursor connection status, account read and setup admission on the core
// (CAN-9909).
//
// The core owns the `cursorEnabled` preference, setup/account-change
// admission, managed runtime install inspection (`runtimeStatus.get`), and
// managed CLI account reads (`account.get`): it admits and reserves one setup
// or account change at a time, writes `cursorEnabled: false` on setup reserve
// or disconnect, writes `cursorEnabled: true` only when the admitted setup
// finishes (`enable`), and stands down/drains in-flight account probes before
// main runs connect, account change (logout/login), or disconnect. Generic and
// owner preferences saves refuse any change to `cursorEnabled`.
//
// Electron main keeps runtime installation/downloads, browser sign-in,
// account changes, and model discovery until a production split agent worker
// owns provider runtime writes.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_CURSOR_CONNECTION_GRANT = 'core.cursor.connection' as const;

/** Every refusal code the Cursor connection operations use. */
export const CORE_CURSOR_CONNECTION_ERROR_CODES = [
  // Another setup or disconnect currently holds the admission slot.
  'core.cursor.connection.busy',
  // The named setup was cancelled before or during its admission.
  'core.cursor.connection.cancelled',
  // `enable` was called for a setup that does not hold the active reservation.
  'core.cursor.connection.notReserved',
  // Any other failure, such as an unreadable or held preferences document.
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

/** An instruction's refusals: only the codes its handler can raise. */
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
    // Cheap core-owned status: reads `cursorEnabled` from the daemon
    // preferences document and whether a setup/disconnect slot is active.
    'core.cursor.connection.status.get': defineCanopyQuery({
      plane: 'core',
      domain: 'cursor',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_CURSOR_CONNECTION_GRANT],
      idempotency: 'inherent',
      params: z.strictObject({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreCursorConnectionStatusSchema,
      error: cursorQueryError,
    }),
    // Full runtime status: combines daemon `cursorEnabled` and setup slot
    // state with pinned artifact metadata and local install inspection.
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
    // Verifies the installed pinned Cursor runtime and probes the signed-in
    // account via `status --format json` using a throwaway scratch overlay
    // with the shared private home for sign-in reads/refreshes.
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

// Every write is idempotency `none`: a lost reply is never replayed, and the
// next `status.get` shows whether it landed.
export const CORE_CURSOR_CONNECTION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Admits and reserves a setup slot and sets `cursorEnabled: false` before
    // main installs or signs in to the Cursor runtime.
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
    // Saves `cursorEnabled: true` and releases the reservation for `setupId`.
    // Refused if `setupId` was cancelled or does not hold the active slot.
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
    // Cancels and releases the named setup reservation. A cancel that arrives
    // before `setup.reserve` is remembered and refuses that setup when it arrives.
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
    // Reserves the admission slot without changing `cursorEnabled` and drains
    // any in-flight daemon account probes before main runs account change
    // (`logout` / browser sign-in).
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
    // Releases the named account-change reservation. A release that overtakes
    // `accountChange.reserve` is remembered and refuses that reservation.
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
    // Saves `cursorEnabled: false`. Refused while a setup or account change holds the slot.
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

/** Every operation the daemon serves for the Cursor connection. */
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
