import type { JSX } from 'react';
import { useShallow } from 'zustand/shallow';
import { NoticeButton } from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import {
  connectIssueTrackerLabel,
  openIssueTrackerSettings,
} from '@/lib/issueTrackers';
import {
  currentLinkSendFailure,
  useHomeComposerStore,
} from '@/stores/homeComposerStore';

interface HomeSendErrorBannerProps {
  readonly onRetry: (() => void) | null;
}

export function HomeSendErrorBanner({
  onRetry,
}: HomeSendErrorBannerProps): JSX.Element | null {
  const {
    sendError,
    sendErrorRetryable,
    connectTrackerId,
    isSending,
    setSendError,
  } = useHomeComposerStore(
    useShallow((s) => ({
      sendError: s.sendError,
      sendErrorRetryable: s.sendErrorRetryable,
      connectTrackerId: currentLinkSendFailure(s)?.connectTracker ?? null,
      isSending: s.isSending,
      setSendError: s.setSendError,
    })),
  );
  if (!sendError) return null;
  return (
    <DesktopErrorBanner
      errorSource="home-composer-error"
      testId="home-composer-error"
      className="pointer-events-auto"
      onDismiss={(): void => setSendError(null)}
      dismissLabel="Dismiss"
      error={sendError.error}
      {...(sendError.details === undefined
        ? {}
        : { details: sendError.details })}
      blockMessageFromReplay
      {...(sendErrorRetryable && onRetry
        ? { onRetry, retrying: isSending }
        : {})}
      {...(connectTrackerId === null
        ? {}
        : {
            primaryAction: (
              <NoticeButton
                variant="primary"
                data-testid="home-composer-error-connect-tracker"
                onClick={(): void => openIssueTrackerSettings(connectTrackerId)}
              >
                {connectIssueTrackerLabel(connectTrackerId)}
              </NoticeButton>
            ),
          })}
    />
  );
}
