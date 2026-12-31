import type { JSX, ReactNode } from 'react';
import type {
  AppError,
  AppErrorDisplayPolicy,
} from '@canopy/protocol/app-errors';
import { ErrorBanner } from '../primitives/StatusBlocks';

export interface RepositoryCloneErrorProps {
  readonly message: string | AppError;
  readonly id?: string;
  readonly testId?: string;
  readonly prefix?: string;
  readonly details?: string;
  readonly onRetry?: () => void;
  readonly onDismiss?: () => void;
  readonly displayPolicy?: AppErrorDisplayPolicy;
  readonly reportAction?: (error: AppError) => ReactNode;
}

export function RepositoryCloneError({
  message,
  id,
  testId,
  prefix,
  details,
  onRetry,
  onDismiss,
  displayPolicy,
  reportAction,
}: RepositoryCloneErrorProps): JSX.Element {
  return (
    <div id={id}>
      <ErrorBanner
        errorSource="repository-clone"
        className=""
        error={
          prefix && typeof message === 'string'
            ? `${prefix}: ${message}`
            : message
        }
        blockMessageFromReplay
        {...(testId === undefined ? {} : { testId })}
        {...(details === undefined ? {} : { details })}
        {...(onRetry ? { onRetry } : {})}
        {...(onDismiss ? { onDismiss } : {})}
        {...(displayPolicy ? { displayPolicy } : {})}
        {...(reportAction ? { reportAction } : {})}
      />
    </div>
  );
}
