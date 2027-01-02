import { CanopyClientError } from '@canopy/core-client';
import { canopyDaemonRefusal } from '@canopy/core-client/node';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CANOPY_OVERLOAD_MESSAGE,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from './electron-daemon-connection';

export const ACTIVE_WORK_CLOSE_REFUSAL =
  'The chat cannot be closed while it has active, queued, or pending plan work';
export const WAITING_MESSAGE_CLOSE_REFUSAL =
  'A message is waiting to start in this chat. Wait for it to finish, then close the chat.';

const NOT_REACHED: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The background service could not be reached.',
  retry: { kind: 'never' },
};

export function chatDaemonConnectTimedOut(error: unknown): boolean {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  return (
    daemonUnreachableReason(error) === 'connect_timeout' ||
    daemonUnreachableReason(cause) === 'connect_timeout'
  );
}

function daemonNotReached(error: unknown): boolean {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  return (
    daemonUnreachableReason(error) !== null ||
    daemonUnreachableReason(cause) !== null ||
    canopyDaemonRefusal(error) !== null
  );
}

export function daemonChatRefusal(
  error: unknown,
): CanopyErrorPayload | undefined {
  if (daemonNotReached(error)) return NOT_REACHED;
  return error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
    ? error.payload
    : undefined;
}

export function refusalHasReason(
  { details }: CanopyErrorPayload,
  reason:
    | 'chat_storage_unreadable'
    | 'close_hooks_unavailable'
    | 'turn_live'
    | 'workspace_manifest_unreadable',
): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === reason
  );
}

export function isConnectionOverload({
  kind,
  message,
}: CanopyErrorPayload): boolean {
  return (
    (kind === 'resource_exhausted' || kind === 'unavailable') &&
    message === CANOPY_OVERLOAD_MESSAGE
  );
}

const PASSING_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'cancelled',
  'deadline_exceeded',
  'resource_exhausted',
  'unavailable',
]);

export function refusalCanPass(refusal: CanopyErrorPayload): boolean {
  const { kind, code } = refusal;
  if (refusalHasReason(refusal, 'chat_storage_unreadable')) return false;
  return (
    PASSING_KINDS.has(kind) ||
    (kind === 'internal' && code === undefined) ||
    code === 'core.chat.scope.deleting' ||
    refusalHasReason(refusal, 'workspace_manifest_unreadable')
  );
}
