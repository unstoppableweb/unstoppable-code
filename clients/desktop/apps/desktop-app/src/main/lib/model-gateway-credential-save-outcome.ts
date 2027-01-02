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
  GatewayCredentialStorageUnavailableError,
} from './model-gateway-credential-store';

export type ModelGatewayCredentialSaveOutcome =
  | { readonly ok: true; readonly result: ModelGatewayCredentialSaveResult }
  | {
      readonly ok: false;
      readonly error: CanopyErrorPayload;
      readonly runtimeCause: unknown;
    };

export interface ModelGatewayCredentialSaveRun {
  readonly outcome: ModelGatewayCredentialSaveOutcome | null;
  readonly legacy:
    | { readonly value: ModelGatewayCredentialValidation }
    | { readonly error: unknown };
}

export interface ModelGatewayCredentialSaveSettlement {
  readonly result: ModelGatewayCredentialSaveResult;
  readonly legacy: ModelGatewayCredentialValidation;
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
    retry:
      kind === 'conflict'
        ? { kind: 'after_refresh', resource: 'core.integration.cloudAccount' }
        : { kind: 'never' },
  };
}

function saveErrorPayload(
  error: unknown,
  signal: AbortSignal | undefined,
): CanopyErrorPayload {
  if (
    (error instanceof CanopyOperationError ||
      error instanceof CanopyClientError) &&
    error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
  )
    return error.payload;
  if (signal?.aborted === true)
    return codedError(
      'core.integration.modelGatewayCredential.cancelled',
      'cancelled',
      'The gateway key save was cancelled.',
    );
  if (
    error instanceof GatewayCredentialStorageUnavailableError &&
    error.secureStorageFailure
  )
    return codedError(
      'core.integration.modelGatewayCredential.storageUnavailable',
      'unavailable',
      'Secure storage is unavailable for this credential.',
    );
  if (error instanceof GatewayCredentialAuthorizationUnavailableError)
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
  if (
    error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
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
  return {
    kind: 'internal',
    message: 'The gateway key save failed.',
    retry: { kind: 'never' },
  };
}

export async function runModelGatewayCredentialSave(
  input: unknown,
  signal: AbortSignal | undefined,
  save: () => Promise<ModelGatewayCredentialSaveSettlement>,
): Promise<ModelGatewayCredentialSaveRun> {
  const typed = ModelGatewayCredentialSaveParamsSchema.safeParse(input).success;
  try {
    const settled = await save();
    return {
      outcome: typed ? { ok: true, result: settled.result } : null,
      legacy: { value: settled.legacy },
    };
  } catch (error) {
    return {
      outcome: typed
        ? {
            ok: false,
            error: saveErrorPayload(error, signal),
            runtimeCause: error,
          }
        : null,
      legacy: { error },
    };
  }
}

export function legacyModelGatewayCredentialSave(
  run: ModelGatewayCredentialSaveRun,
): ModelGatewayCredentialValidation {
  if ('error' in run.legacy) throw run.legacy.error;
  return run.legacy.value;
}

export function modelGatewayCredentialConnectSaved(
  run: ModelGatewayCredentialSaveRun,
): boolean {
  if (run.outcome === null) return legacyModelGatewayCredentialSave(run).valid;
  if (!run.outcome.ok) throw run.outcome.runtimeCause;
  return run.outcome.result.action === 'saved';
}
