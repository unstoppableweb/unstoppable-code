'use client';

import type { JSX, ReactNode } from 'react';
import type {
  AppError,
  AppErrorDisplayPolicy,
} from '@canopy/protocol/app-errors';
import { ErrorBanner } from '@canopy/ui-shared/components';

export interface PullRequestActionErrorProps {
  readonly error: string | AppError | null | undefined;
  readonly details?: string;
  readonly errorRecordingDisabled?: boolean;
  readonly onDismiss: () => void;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
  readonly onStartOver?: () => void;
  readonly starting?: boolean;
  readonly secondaryAction?: ReactNode;
  readonly displayPolicy: AppErrorDisplayPolicy;
  readonly renderReportAction?: (error: AppError) => ReactNode;
}

export function PullRequestActionError({
  error,
  details,
  errorRecordingDisabled,
  onDismiss,
  onRetry,
  retrying,
  onStartOver,
  starting,
  secondaryAction,
  displayPolicy,
  renderReportAction,
}: PullRequestActionErrorProps): JSX.Element | null {
  if (!error) return null;
  return (
    <div className="shrink-0 px-3 pt-2">
      <ErrorBanner
        errorSource="pr-action-error"
        className=""
        error={error}
        blockMessageFromReplay
        testId="pr-action-error"
        dismissTestId="pr-action-error-dismiss"
        onDismiss={onDismiss}
        displayPolicy={displayPolicy}
        {...(details === undefined ? {} : { details })}
        {...(errorRecordingDisabled ? { errorRecordingDisabled } : {})}
        {...(onRetry ? { onRetry, retrying: retrying === true } : {})}
        {...(onStartOver ? { onStartOver, starting: starting === true } : {})}
        {...(secondaryAction ? { secondaryAction } : {})}
        {...(renderReportAction ? { reportAction: renderReportAction } : {})}
      />
    </div>
  );
}
