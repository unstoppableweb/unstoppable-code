'use client';

import type { JSX } from 'react';
import { SharedContainerOwnerDepartureNotices } from '@canopy/ui-shared/components';
import { useSharedContainerOwnerDepartures } from './use-shared-container-owner-departures';
import { SharedContainerOwnerDeparturesFeedback } from './shared-container-owner-departures-feedback';

/** Match the revoked share even if the chat has been shared again since. */
export function SharedChatAccessLost({
  containerId,
}: {
  readonly containerId: string | null;
}): JSX.Element {
  const ownerDepartures = useSharedContainerOwnerDepartures(
    containerId ?? undefined,
  );
  const { notices, dismissingIds, dismiss, error, refresh } = ownerDepartures;
  const matching = notices.filter(
    (notice) => notice.containerId === containerId,
  );
  const failedNoticeId = error?.kind === 'dismiss' ? error.noticeId : null;
  const matchingError =
    containerId !== null &&
    (error?.kind === 'load' ||
      matching.some((notice) => notice.id === failedNoticeId))
      ? error
      : null;
  return (
    <section
      data-testid="shared-chat-access-lost"
      className="flex h-full min-h-55 items-center justify-center p-6 text-center text-s fg-secondary"
    >
      <div className="flex w-full max-w-md flex-col gap-2">
        {matching.length > 0 ? (
          <SharedContainerOwnerDepartureNotices
            notices={matching}
            dismissingIds={dismissingIds}
            onDismiss={(noticeId): void => {
              void dismiss(noticeId);
            }}
            className="w-full max-w-md text-left"
          />
        ) : (
          'You no longer have access to this chat.'
        )}
        <SharedContainerOwnerDeparturesFeedback
          error={matchingError}
          retrying={ownerDepartures.retrying}
          retry={(): Promise<void> =>
            failedNoticeId === null ? refresh() : dismiss(failedNoticeId)
          }
        />
      </div>
    </section>
  );
}
