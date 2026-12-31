import {
  CoreCoworkRequestError,
  isQueueRetryExpired,
  isUnknownKeyedWriteOutcome,
} from '@canopy/app-state/core-cowork';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

export const QUEUE_COMMAND_UNCONFIRMED_NOTICE =
  "Couldn't confirm that. The queue now shows where things stand.";

export const QUEUE_EDIT_UNCONFIRMED_NOTICE =
  'Your edit may have saved. The queue now shows the current text.';

export const QUEUE_RETRY_EXPIRED_NOTICE = 'Your view has been refreshed.';

export const QUEUE_COMMAND_UNREAD_NOTICE =
  "Couldn't confirm that yet. Still checking the queue.";

export const QUEUE_EDIT_UNREAD_NOTICE =
  'Your edit may have saved. Still checking the queue.';

export const QUEUE_REREAD_MS = { base: 250, max: 8_000 } as const;

export function queueRereadDelayMs(
  failed: number,
  backoff: { readonly base: number; readonly max: number } = QUEUE_REREAD_MS,
): number {
  return Math.min(
    backoff.base * 2 ** Math.min(Math.max(failed, 1) - 1, 30),
    backoff.max,
  );
}

export interface QueueRead {
  readonly installed: boolean;
  readonly shown: Promise<void>;
}

export class WebCoreQueueCommandUnsettledError extends CoreCoworkRequestError {
  readonly queueRead: QueueRead;

  constructor(payload: CanopyErrorPayload, queueRead: QueueRead) {
    super(payload);
    this.name = 'WebCoreQueueCommandUnsettledError';
    this.queueRead = queueRead;
  }
}

export function pendingQueueRead(error: unknown): Promise<void> | undefined {
  return error instanceof WebCoreQueueCommandUnsettledError &&
    !error.queueRead.installed
    ? error.queueRead.shown
    : undefined;
}

export function isUnconfirmedQueueWrite(error: unknown): boolean {
  return (
    error instanceof CoreCoworkRequestError &&
    isUnknownKeyedWriteOutcome(error.payload)
  );
}

export function isQueueCommandUnsettled(
  error: unknown,
): error is CoreCoworkRequestError {
  return (
    error instanceof CoreCoworkRequestError &&
    (isQueueRetryExpired(error.payload) ||
      isUnknownKeyedWriteOutcome(error.payload))
  );
}

export function queueShownNotice(
  error: unknown,
  command: 'cancel' | 'force' | 'edit',
): string {
  if (
    error instanceof CoreCoworkRequestError &&
    isQueueRetryExpired(error.payload)
  )
    return QUEUE_RETRY_EXPIRED_NOTICE;
  return command === 'edit'
    ? QUEUE_EDIT_UNCONFIRMED_NOTICE
    : QUEUE_COMMAND_UNCONFIRMED_NOTICE;
}

export function queueCommandNotice(
  error: unknown,
  command: 'cancel' | 'force' | 'edit',
): string | null {
  if (!isQueueCommandUnsettled(error)) return null;
  if (pendingQueueRead(error) === undefined)
    return queueShownNotice(error, command);
  return command === 'edit'
    ? QUEUE_EDIT_UNREAD_NOTICE
    : QUEUE_COMMAND_UNREAD_NOTICE;
}
