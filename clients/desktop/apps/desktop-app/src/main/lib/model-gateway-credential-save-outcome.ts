import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ModelGatewayCredentialValidation } from '@canopy/desktop-shared/types';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  ModelGatewayCredentialSaveParamsSchema,
  type ModelGatewayCredentialSaveCode,
  type ModelGatewayCredentialSaveResult,
} from '@canopy/protocol/canopy-core/core';
import {
  GatewayCredentialAccountChangedError,
  GatewayCredentialAuthorizationUnavailableError,
  GatewayCredentialOutsideAccountPolicyError,
  GatewayCredentialStorageUnavailableError,
} from './model-gateway-credential-store';
import { MODEL_GATEWAY_OWNED_CUSTODY } from './model-gateway-owned-custody';

/*
 * The desktop's map of its gateway key save onto the typed internal outcome
 * of `core.integration.modelGatewayCredential.save` (CAN-8794). It only
 * observes: the save keeps its writer, ordering, probes and errors, and every
 * legacy caller gets the value or rejection it got before.
 */

export type ModelGatewayCredentialSaveOutcome =
  | { readonly ok: true; readonly result: ModelGatewayCredentialSaveResult }
  | {
      readonly ok: false;
      readonly error: CanopyErrorPayload;
      /** The host error each legacy caller rethrows, unchanged. */
      readonly runtimeCause: unknown;
    };

/** One save: its typed outcome and the legacy settlement of the same run. */
export interface ModelGatewayCredentialSaveRun {
  /** Null for input outside the params, which stays untyped (compatibility debt). */
  readonly outcome: ModelGatewayCredentialSaveOutcome | null;
  readonly legacy:
    | { readonly value: ModelGatewayCredentialValidation }
    | { readonly error: unknown };
}

/** What a completed save reports: its typed result and its legacy value. */
export interface ModelGatewayCredentialSaveSettlement {
  readonly result: ModelGatewayCredentialSaveResult;
  readonly legacy: ModelGatewayCredentialValidation;
}

/** Set by the save while the store's own write runs. */
export interface ModelGatewayCredentialSaveProgress {
  writing: boolean;
}

function codedError(
  code: ModelGatewayCredentialSaveCode,
  kind: CanopyErrorPayload['kind'],
  message: string,
): CanopyErrorPayload {
  return {
    kind,
    code,
    message,
    // A changed account is retried once the signed-in account is re-read.
    retry:
      kind === 'conflict'
        ? { kind: 'after_refresh', resource: 'core.integration.cloudAccount' }
        : { kind: 'never' },
  };
}

/** Classes only, never message text. No payload carries the key. */
function saveErrorPayload(
  error: unknown,
  signal: AbortSignal | undefined,
  writing: boolean,
): CanopyErrorPayload {
  // CAN-10598 (G-2c): a custody save already sent runs on whatever the
  // caller's signal does, so its outcome-unknown (the key may be stored)
  // outranks the abort.
  if (
    MODEL_GATEWAY_OWNED_CUSTODY &&
    (error instanceof CanopyOperationError ||
      error instanceof CanopyClientError) &&
    error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
  )
    return error.payload;
  // Any failure after the abort is the cancellation, whichever step noticed
  // it: an account switch also fails the hosted session's authorization and
  // the store's account fences with their own errors. Both stores commit last
  // and the steps after the write catch their own errors, so a failure leaves
  // no key behind. The exception, under any code: a failed directory flush
  // after the device store's rename (`StorageOutcomeUnknownError`).
  if (signal?.aborted === true)
    return codedError(
      'core.integration.modelGatewayCredential.cancelled',
      'cancelled',
      'The gateway key save was cancelled.',
    );
  // As validate reads it: the device store also wraps a plain file-read error,
  // which takes the classification below.
  if (
    error instanceof GatewayCredentialStorageUnavailableError &&
    error.secureStorageFailure
  )
    return codedError(
      'core.integration.modelGatewayCredential.storageUnavailable',
      'unavailable',
      'Secure storage is unavailable for this credential.',
    );
  if (
    error instanceof GatewayCredentialAuthorizationUnavailableError ||
    error instanceof GatewayCredentialOutsideAccountPolicyError
  )
    return codedError(
      'core.integration.modelGatewayCredential.outsideAccountPolicy',
      'permission_denied',
      "The account's policy does not cover this credential.",
    );
  if (error instanceof GatewayCredentialAccountChangedError)
    return codedError(
      'core.integration.modelGatewayCredential.accountChanged',
      'conflict',
      'The account or its gateway authorization changed during the save.',
    );
  // CAN-10598 (G-2c): the custody's save answered with its own code; the
  // ones main has map to main's payload, the rest (notServed, notSeeded,
  // outcome-unknown, an unreachable daemon) keep the custody's.
  if (
    MODEL_GATEWAY_OWNED_CUSTODY &&
    (error instanceof CanopyOperationError ||
      error instanceof CanopyClientError)
  ) {
    if (
      error.payload.code ===
      'core.integration.modelGatewayCredential.writeFailed'
    )
      return codedError(
        'core.integration.modelGatewayCredential.writeFailed',
        'unavailable',
        "The gateway key couldn't be saved.",
      );
    if (
      error.payload.code === 'core.integration.modelGatewayCredential.cancelled'
    )
      return codedError(
        'core.integration.modelGatewayCredential.cancelled',
        'cancelled',
        'The gateway key save was cancelled.',
      );
    return error.payload;
  }
  if (writing)
    return codedError(
      'core.integration.modelGatewayCredential.writeFailed',
      'unavailable',
      "The gateway key couldn't be saved.",
    );
  // Before the write, such as the caller's own re-authorization: no
  // operation-specific distinction applies.
  return {
    kind: 'internal',
    message: 'The gateway key save failed.',
    retry: { kind: 'never' },
  };
}

/**
 * Runs `save` once and settles it both ways. Its steps after the write catch
 * their own errors, so a completed write always reports `saved` or `cleared`.
 */
export async function runModelGatewayCredentialSave(
  input: unknown,
  signal: AbortSignal | undefined,
  save: (
    progress: ModelGatewayCredentialSaveProgress,
  ) => Promise<ModelGatewayCredentialSaveSettlement>,
): Promise<ModelGatewayCredentialSaveRun> {
  const typed = ModelGatewayCredentialSaveParamsSchema.safeParse(input).success;
  const progress: ModelGatewayCredentialSaveProgress = { writing: false };
  try {
    const settled = await save(progress);
    return {
      outcome: typed ? { ok: true, result: settled.result } : null,
      legacy: { value: settled.legacy },
    };
  } catch (error) {
    return {
      outcome: typed
        ? {
            ok: false,
            error: saveErrorPayload(error, signal, progress.writing),
            runtimeCause: error,
          }
        : null,
      legacy: { error },
    };
  }
}

/** The legacy value, or the legacy rejection rethrown. */
export function legacyModelGatewayCredentialSave(
  run: ModelGatewayCredentialSaveRun,
): ModelGatewayCredentialValidation {
  if ('error' in run.legacy) throw run.legacy.error;
  return run.legacy.value;
}

/**
 * Whether a connect's save stored its key. A typed failure rethrows its
 * runtime cause, so each connect's `instanceof` mapping is unchanged.
 */
export function modelGatewayCredentialConnectSaved(
  run: ModelGatewayCredentialSaveRun,
): boolean {
  if (run.outcome === null) return legacyModelGatewayCredentialSave(run).valid;
  if (!run.outcome.ok) throw run.outcome.runtimeCause;
  return run.outcome.result.action === 'saved';
}
