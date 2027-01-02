import {
  isBackgroundServiceNotRunning,
  isRefusedBeforeSave,
} from '../agent-runs/background-service-refusal';

export class RebaseResolutionChatNotStartedError extends Error {
  public constructor(cause: unknown, createdTitle: string | undefined) {
    super(notStartedMessage(cause, createdTitle));
    this.name = 'RebaseResolutionChatNotStartedError';
    withCause(this, cause);
  }
}

export function withCause<E extends Error>(error: E, cause: unknown): E {
  return Object.defineProperty(error, 'cause', {
    value: cause,
    configurable: true,
    writable: true,
  });
}

export function isOutcomeUnknown(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('outcome' in error && error.outcome === 'outcome_unknown') return true;
  return 'runtimeCause' in error && isOutcomeUnknown(error.runtimeCause);
}

export const SERVICE_AWAY_KINDS: ReadonlySet<unknown> = new Set([
  'unavailable',
  'deadline_exceeded',
]);

function saysServiceAway(error: object): boolean {
  if (!('payload' in error)) return false;
  const { payload } = error;
  if (typeof payload !== 'object' || payload === null) return false;
  if ('kind' in payload && SERVICE_AWAY_KINDS.has(payload.kind)) return true;
  const details = 'details' in payload ? payload.details : undefined;
  return (
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    details.reason === 'chat_unread' &&
    'unread' in details &&
    details.unread === true
  );
}

export function failedWithServiceAway(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (
    saysServiceAway(error) ||
    (isRefusedBeforeSave(error) && isBackgroundServiceNotRunning(error))
  );
}

export function isServiceAway(error: unknown): boolean {
  return failedWithServiceAway(error) && !isOutcomeUnknown(error);
}

function notStartedMessage(
  cause: unknown,
  createdTitle: string | undefined,
): string {
  if (isOutcomeUnknown(cause))
    return 'An agent may already be running on this conflict. Check the chats here before you resolve it by hand.';
  const reason = cause instanceof Error ? cause.message : String(cause);
  return createdTitle === undefined
    ? `No agent was started: ${reason}`
    : `The chat "${createdTitle}" was created, but its agent didn't start: ${reason}`;
}
