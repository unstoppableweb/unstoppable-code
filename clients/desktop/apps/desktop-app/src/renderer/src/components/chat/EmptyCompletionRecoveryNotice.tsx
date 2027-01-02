import { type JSX, useState } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/components';
import type { EmptyCompletionRecoveryView } from '@/stores/chat/empty-completion';
import { FeedbackModal } from '../feedback/FeedbackModal';

export interface EmptyCompletionRecoveryNoticeProps {
  recovery: EmptyCompletionRecoveryView;
  onResume: () => void;
  onRetry: () => void;
  busy?: boolean;
  error?: string | null;
  onDismiss?: () => void;
}

export function EmptyCompletionRecoveryNotice({
  recovery,
  onResume,
  onRetry,
  busy = false,
  error = null,
  onDismiss,
}: EmptyCompletionRecoveryNoticeProps): JSX.Element {
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  const message = recovery.repeatsToolActivity
    ? 'Resume picks up where it stopped. Try again is off because it could repeat work already done.'
    : 'Resume picks up where it stopped. Try again sends your message again.';

  return (
    <>
      <Notice
        intent="attention"
        title="The reply came back empty."
        data-testid="empty-completion-recovery"
        actionsPlacement="below"
        onDismiss={onDismiss}
        {...(error ? { detail: error } : {})}
        actions={
          <>
            <NoticeButton
              variant="secondary"
              onClick={(): void => setFeedbackOpen(true)}
              data-testid="empty-completion-recovery-report"
            >
              Report this
            </NoticeButton>
            {recovery.canRetryPrompt && (
              <NoticeButton
                variant="secondary"
                disabled={busy || recovery.repeatsToolActivity}
                onClick={onRetry}
                data-testid="empty-completion-recovery-retry"
              >
                Try again
              </NoticeButton>
            )}
            <NoticeButton
              variant="primary"
              disabled={busy}
              onClick={onResume}
              data-testid="empty-completion-recovery-resume"
            >
              {busy ? 'Resuming…' : 'Resume'}
            </NoticeButton>
          </>
        }
      >
        {message}
      </Notice>
      {feedbackOpen && (
        <FeedbackModal
          initialReportType="bug"
          onClose={(): void => setFeedbackOpen(false)}
        />
      )}
    </>
  );
}
