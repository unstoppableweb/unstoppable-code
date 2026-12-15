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
// The Cursor connection status and setup admission on the core (CAN-9909).
//
// Under RC-10 / CAN-3745, the core owns only the `cursorEnabled` preference
// and setup admission: it admits and reserves one setup at a time, writes
// `cursorEnabled: false` on reserve or disconnect, and writes
// `cursorEnabled: true` only when the admitted setup finishes (`enable`).
// Generic and owner preferences saves refuse any change to `cursorEnabled`.
//
// Electron main keeps runtime installation, CLI sign-in, account reads,
// account changes, and model discovery until a production split agent worker
// owns provider runtime operations.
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

export const CoreCursorSetupReserveResultSchema = z.strictObject({
  setupId: SETUP_ID,
  enabled: z.boolean(),
  setupActive: z.boolean(),
});
export type CoreCursorSetupReserveResult = z.output<
  typeof CoreCursorSetupReserveResultSchema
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
    // Saves `cursorEnabled: false`. Refused while a setup holds the slot.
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
