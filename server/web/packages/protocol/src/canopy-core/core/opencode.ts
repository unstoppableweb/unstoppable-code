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
import { CanopyErrorPayloadSchema } from '../errors';
import { inherentOperationErrorSchema } from './shared';

// ---------------------------------------------------------------------------
// The managed OpenCode connection on the core (CAN-9909, RC-10 / CAN-3745).
//
// Core owns only the `opencodeEnabled` preference write (through its own
// preferences document, with client-level write admission) and the setup
// reservation lifecycle: `connect` admits and reserves the setup and saves
// `opencodeEnabled: false`, `enable` saves `opencodeEnabled: true` for that
// same setup, and `cancel` and `disconnect` end it. Electron main keeps
// runtime installation, revocation, provider sign-in, and model/account
// discovery (worker work core never runs) until a production split agent
// worker exists. Main also keeps the window that owns each setup, the Remote
// Control sign-in guards, its live runtime leases, the model registry and
// the account snapshot. Nothing here calls back into main.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_OPENCODE_GRANT = 'core.opencode.connection' as const;

/** Every refusal code the OpenCode operations use. */
export const CORE_OPENCODE_ERROR_CODES = [
  // Another setup (connect or disconnect) is running; nothing changed.
  'core.opencode.setupRunning',
  // `enable` named no setup that is admitted and current; nothing changed.
  'core.opencode.setupNotCurrent',
  // The setup was cancelled or ran out of time; nothing was enabled.
  'core.opencode.cancelled',
  // Any other failure, with the service's own user-facing copy.
  'core.opencode.failed',
] as const;
export type CoreOpenCodeErrorCode = (typeof CORE_OPENCODE_ERROR_CODES)[number];

/** The most time one setup may run, as Settings has always allowed. */
export const CORE_OPENCODE_SETUP_TIMEOUT_MS = 10 * 60_000;

const OPERATION_ID = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export const CoreOpenCodeStatusResultSchema = z.strictObject({
  /** Whether `opencodeEnabled` is persisted true and no setup is running. */
  enabled: z.boolean(),
  /** A connect or disconnect is running on the daemon. */
  setupRunning: z.boolean(),
});

const openCodeError = CanopyErrorPayloadSchema.extend({
  code: z.enum(CORE_OPENCODE_ERROR_CODES).optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export const CORE_OPENCODE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    // Reads the `opencodeEnabled` preference and setup reservation state.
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
  },
);

export const CORE_OPENCODE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Admits and reserves a setup and saves `opencodeEnabled: false`. The
    // setup stays open for `enable` until it is cancelled or its time runs
    // out. Main revokes its live runtimes, installs and discovers only after
    // this succeeds.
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
    // Ends the admitted setup with this id by saving `opencodeEnabled: true`.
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
    // Ends the setup with this id, or any setup, with nothing enabled.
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
    // Saves `opencodeEnabled: false`.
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

/** Every operation the daemon serves for OpenCode. */
export const CORE_OPENCODE_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_OPENCODE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_OPENCODE_INSTRUCTION_DEFINITIONS),
];

export type CoreOpenCodeQueryName =
  keyof typeof CORE_OPENCODE_QUERY_DEFINITIONS;
export type CoreOpenCodeInstructionName =
  keyof typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS;
export type CoreOpenCodeQueryResult<K extends CoreOpenCodeQueryName> = z.output<
  (typeof CORE_OPENCODE_QUERY_DEFINITIONS)[K]['result']
>;
export type CoreOpenCodeInstructionParams<
  K extends CoreOpenCodeInstructionName,
> = z.input<(typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS)[K]['params']>;
export type CoreOpenCodeInstructionResult<
  K extends CoreOpenCodeInstructionName,
> = z.output<(typeof CORE_OPENCODE_INSTRUCTION_DEFINITIONS)[K]['result']>;
