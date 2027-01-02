import { CanopyOperationError } from '../../runtime/errors';

export function executionSecretNotGrantedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.executionSecret.notGranted',
    message:
      'This work was not granted the secrets it asked for. Start it again.',
    retry: { kind: 'never' },
  });
}

export class ExecutionSecretSourceUnavailableError extends Error {
  constructor(
    message: string,
    readonly repair: string,
  ) {
    super(message);
    this.name = 'ExecutionSecretSourceUnavailableError';
  }
}

export const MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR =
  "An MCP server's saved secrets can't be read. Re-enter them in the server's settings, then start this work again.";

export const MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR =
  "This server's saved secrets can't be read. Re-enter them in its settings, then try again.";

export function executionSecretUnavailableError(
  reason?: 'source_failed',
  repair?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.executionSecret.unavailable',
    message:
      repair ??
      'A secret this work needs is no longer available. Check its environment, integration or shared-container values, then start it again.',
    ...(reason && { details: { reason } }),
    retry: { kind: 'never' },
  });
}

export function executionSecretRevokedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.executionSecret.revoked',
    message: 'The secrets for this work were withdrawn before it started.',
    retry: { kind: 'never' },
  });
}

export function executionSecretUnsupportedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.executionSecret.unsupported',
    message: 'This worker cannot receive account-proxy routes yet.',
    retry: { kind: 'never' },
  });
}

export class ExecutionSecretStageError extends Error {
  constructor(
    readonly code: 'invalid_bindings' | 'already_staged' | 'capacity',
    message: string,
  ) {
    super(message);
    this.name = 'ExecutionSecretStageError';
  }
}
