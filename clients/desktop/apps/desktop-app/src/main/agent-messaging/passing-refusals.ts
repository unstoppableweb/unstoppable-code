import { ChatTurnBusyError } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { DiscoveryError } from '@canopy/core-runtime/node/chat/host/turn-edges/discovery-errors';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

type PassingReason = 'chat_settings_unread' | 'chat_settings_changed';
const PASSING_REASONS: ReadonlySet<unknown> = new Set<
  PassingReason | 'chat_unread'
>(['chat_settings_unread', 'chat_settings_changed', 'chat_unread']);

export function passingRefusal(
  message: string,
  reason: PassingReason,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

export function refusalReason(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { details } = error.payload;
  return typeof details === 'object' && details !== null && 'reason' in details
    ? details.reason
    : undefined;
}

export function isChatLimitRefusal(
  error: unknown,
): error is CanopyOperationError {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    'limit' in details &&
    details.limit === 'active_chats'
  );
}

export function refusesApprovalMode(error: unknown): boolean {
  const reason = refusalReason(error);
  return reason === 'approval_widened' || reason === 'approval_unavailable';
}

export function isPassingRefusal({
  code,
  cause,
}: {
  readonly code: string;
  readonly cause?: unknown;
}): boolean {
  if (code === 'owner_context_unavailable') return true;
  if (cause instanceof CanopyOperationError)
    return (
      cause.payload.kind === 'unavailable' ||
      cause.payload.kind === 'deadline_exceeded' ||
      isChatLimitRefusal(cause) ||
      PASSING_REASONS.has(refusalReason(cause))
    );
  return (
    cause instanceof ChatTurnBusyError ||
    (cause instanceof DiscoveryError && cause.code === 'execution_failed')
  );
}
