'use client';

import type { ReactNode } from 'react';
import { NoticeButton } from '@canopy/ui-shared';
import { WebErrorBanner } from '@/components/web-error-banner';

export const GENERIC_SEND_FAILURE =
  "The desktop didn't receive the message. Try again.";
export const WITHDRAWN_FIRST_MESSAGE = 'You stopped it before it was sent.';
const AUTHORED_SEND_FAILURES: ReadonlySet<string> = new Set([
  GENERIC_SEND_FAILURE,
  WITHDRAWN_FIRST_MESSAGE,
]);

export function sendFailureMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : GENERIC_SEND_FAILURE;
}

export {
  sendResultError,
  isAuthoredSendFailure,
  RemoteControlSendRefusedError,
} from '@/lib/remote-control/chat-send-refusal';

export function SendFailureNotice({
  message,
  title = "Couldn't send your message.",
  authored: authoredByHost = false,
  onDismiss,
  onEdit,
}: {
  message: string;
  title?: string;
  authored?: boolean;
  onDismiss: () => void;
  onEdit?: () => void;
}): ReactNode {
  const authored = authoredByHost || AUTHORED_SEND_FAILURES.has(message);
  return (
    <WebErrorBanner
      errorSource="remote-control-chat-send-error"
      className=""
      error={authored ? `${title} ${message}` : title}
      {...(authored || message === '' ? {} : { details: message })}
      blockMessageFromReplay
      onDismiss={onDismiss}
      dismissTestId="remote-control-chat-send-error-dismiss"
      testId="remote-control-chat-send-error"
      primaryAction={
        onEdit === undefined ? undefined : (
          <NoticeButton
            variant="primary"
            onClick={onEdit}
            data-testid="remote-control-chat-send-error-edit"
          >
            Edit
          </NoticeButton>
        )
      }
    />
  );
}
