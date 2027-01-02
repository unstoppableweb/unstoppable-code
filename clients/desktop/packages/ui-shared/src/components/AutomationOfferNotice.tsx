'use client';

import type { JSX } from 'react';
import { SuggestionCard, type SuggestionCardProps } from './SuggestionCard';

export interface AutomationOfferNoticeProps {
  onCreate: () => void;
  onDismiss: () => void;
  onDismissForever?: () => void;
  testId?: string;
}

export function automationOfferCardProps({
  onCreate,
  onDismiss,
  onDismissForever,
  testId = 'automation-offer-notice',
}: AutomationOfferNoticeProps): SuggestionCardProps {
  return {
    testId,
    title: 'Turn this into a workflow?',
    body: "You've run a similar task before. Make it a workflow to run it on a schedule.",
    ...(onDismissForever
      ? {
          permanentDismiss: {
            label: 'Don’t show again',
            onClick: onDismissForever,
            testId: `${testId}-dismiss-forever`,
          },
        }
      : {}),
    secondaryAction: {
      label: 'Not now',
      onClick: onDismiss,
      testId: `${testId}-dismiss`,
    },
    primaryAction: {
      label: 'Create workflow',
      onClick: onCreate,
      testId: `${testId}-create`,
    },
  };
}

export function AutomationOfferNotice(
  props: AutomationOfferNoticeProps,
): JSX.Element {
  return <SuggestionCard {...automationOfferCardProps(props)} />;
}
