import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

export function missingWriteLease(
  error: unknown,
): CanopyErrorPayload | undefined {
  if (!(
    error instanceof CanopyClientError || error instanceof CanopyOperationError
  ))
    return undefined;
  const { payload } = error;
  return payload.kind === 'not_found' &&
    payload.code === undefined &&
    payload.details === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE &&
    payload.retry.kind === 'never'
    ? payload
    : undefined;
}

export class DaemonWriteLeaseRefusal extends CanopyOperationError {
  constructor(
    lease: CanopyErrorPayload,
    recovery: 'same_request' | 'after_refresh',
  ) {
    const refresh = recovery === 'after_refresh';
    super({
      kind: 'unavailable',
      message: refresh
        ? 'The background service is unavailable. Check the project before trying again.'
        : 'The background service is unavailable. Try again in a moment.',
      ...(lease.referenceId && { referenceId: lease.referenceId }),
      details: {
        reason: 'connection_lost',
        effects: refresh ? 'unknown' : 'none',
      },
      retry: refresh
        ? { kind: 'after_refresh', resource: 'workspaces' }
        : { kind: 'same_request' },
    });
    classifyError(
      this,
      refresh ? 'external.state_changed' : 'external.service_unavailable',
    );
  }
}
