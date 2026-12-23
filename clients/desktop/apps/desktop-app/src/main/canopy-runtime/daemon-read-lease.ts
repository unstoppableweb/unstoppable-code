import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';

/**
 * A query core-daemon refused because its lease was missing when it arrived or
 * expired while it ran. A lease can expire on a connection that stays open, as
 * when the computer sleeps, and is then granted again on it. Both refusals are
 * a code-free `not_found`, which otherwise reads as the thing asked for not
 * existing. A coded `not_found` is the operation's own answer.
 *
 * Queries only: a write whose lease expired while it ran may have been applied.
 */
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
