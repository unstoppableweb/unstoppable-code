'use client';

import type { JSX } from 'react';
import { SuggestionCard, type SuggestionCardProps } from './SuggestionCard';

export type NotificationOfferNoticeBusyAction = 'enable' | 'dismiss' | null;

export interface NotificationOfferNoticeProps {
  busyAction: NotificationOfferNoticeBusyAction;
  saveFailed: boolean;
  retryAction?: NotificationOfferNoticeBusyAction;
  onEnable: () => void;
  onDismiss: () => void;
  testId?: string;
}

export function notificationOfferCardProps({
  busyAction,
  saveFailed,
  retryAction = null,
  onEnable,
  onDismiss,
  testId = 'notification-offer-notice',
}: NotificationOfferNoticeProps): SuggestionCardProps {
  const busy = busyAction !== null;
  return {
    testId,
    title: 'A task finished while you were away',
    body: 'Turn on notifications to hear when a run finishes or needs you.',
    ...(saveFailed
      ? {
          detail: {
            text: "Couldn't save your choice. Try again.",
            testId: `${testId}-save-error`,
          },
        }
      : {}),
    secondaryAction: {
      label: retryAction === 'dismiss' ? 'Try again' : 'Not now',
      busyLabel: 'Saving…',
      disabled: busy || retryAction === 'enable',
      busy: busyAction === 'dismiss',
      onClick: onDismiss,
      testId: `${testId}-dismiss`,
    },
    primaryAction: {
      label: retryAction === 'enable' ? 'Try again' : 'Turn on notifications',
      busyLabel: 'Turning on…',
      disabled: busy || retryAction === 'dismiss',
      busy: busyAction === 'enable',
      onClick: onEnable,
      testId: `${testId}-enable`,
    },
  };
}

export function NotificationOfferNotice(
  props: NotificationOfferNoticeProps,
): JSX.Element {
  return <SuggestionCard {...notificationOfferCardProps(props)} />;
}
