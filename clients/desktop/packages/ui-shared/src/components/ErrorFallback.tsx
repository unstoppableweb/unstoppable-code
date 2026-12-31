'use client';

import { Component, type JSX, type ReactNode } from 'react';
import type { AppErrorPresentation } from '@canopy/protocol/app-errors';
import { recordReportUnavailable } from '../lib/report-unavailable';
import { AppErrorDetails } from '../primitives/AppErrorDetails';
import { ErrorState } from '../primitives/StatusBlocks';

export type ErrorFallbackLayout = 'window' | 'fill' | 'inline';

const LAYOUT_CLASS_NAMES: Record<ErrorFallbackLayout, string> = {
  window: 'flex h-screen w-screen overflow-auto bg-base p-6 fg-primary',
  fill: 'flex h-full min-h-0 w-full min-w-0 flex-1 overflow-auto',
  inline: 'flex w-full min-w-0',
};

export interface ErrorFallbackProps {
  readonly layout: ErrorFallbackLayout;
  readonly message: ReactNode;
  readonly recoveryLabel?: string;
  readonly recoveringLabel?: string;
  readonly onRecover?: () => void;
  readonly recovering?: boolean;
  readonly reportAction?: ReactNode;
  readonly presentation?: Pick<
    AppErrorPresentation,
    'referenceId' | 'rawDetail'
  > | null;
  readonly minHeight?: number;
  readonly testId?: string;
}

class ErrorFallbackDetailsBoundary extends Component<
  { readonly children: ReactNode; readonly referenceId?: string },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(): void {
    recordReportUnavailable(this.props.referenceId);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export function ErrorFallback({
  layout,
  message,
  recoveryLabel,
  recoveringLabel,
  onRecover,
  recovering,
  reportAction,
  presentation,
  minHeight,
  testId,
}: ErrorFallbackProps): JSX.Element {
  const details = presentation ? (
    <ErrorFallbackDetailsBoundary
      key={presentation.referenceId}
      referenceId={presentation.referenceId}
    >
      <AppErrorDetails
        align="center"
        presentation={presentation}
        dataTestId={testId ? `${testId}-details` : 'error-fallback-details'}
      />
    </ErrorFallbackDetailsBoundary>
  ) : undefined;
  return (
    <div
      className={LAYOUT_CLASS_NAMES[layout]}
      style={
        layout === 'inline' && minHeight !== undefined
          ? { minHeight }
          : undefined
      }
      data-testid={testId}
    >
      <div className="m-auto w-full min-w-0 max-w-2xl">
        <ErrorState
          space={layout === 'window' ? 'page' : 'panel'}
          message={message}
          subtitle={details}
          onRetry={onRecover}
          retryLabel={recoveryLabel}
          retryingLabel={recoveringLabel}
          retryVariant="primary"
          retrying={recovering}
          retryTestId={testId ? `${testId}-recover` : undefined}
          secondaryAction={reportAction}
        />
      </div>
    </div>
  );
}
