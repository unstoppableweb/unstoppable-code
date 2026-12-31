import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';

export function isReadLeaseLost(error: unknown): boolean {
  if (
    !(error instanceof CanopyClientError) &&
    !(error instanceof CanopyOperationError)
  )
    return false;
  const { kind, code, message } = error.payload;
  return (
    kind === 'not_found' &&
    code === undefined &&
    (message === DAEMON_LEASE_REQUIRED_MESSAGE ||
      message === DAEMON_LEASE_FENCED_MESSAGES.evicted)
  );
}
