'use client';

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { presentAppError, type AppError } from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import { ReportThisAction } from '@canopy/ui-app/feedback';
import { ErrorFallback } from '@canopy/ui-shared/components';
import { captureWebAppError } from '@/lib/web-app-error';

/** A reload that hasn't replaced the page by now was stopped; free the button. */
const RELOAD_SETTLE_MS = 10_000;

interface WebAppErrorState {
  failed: boolean;
  appError: AppError | null;
  telemetry: FeedbackReportTelemetry | null;
  /** The reload is underway: the button turns busy until the page goes. */
  reloading: boolean;
}

/** Host lifecycle only; recovery, details, action and form are shared UI. */
export class WebAppErrorBoundary extends Component<
  { readonly appName: string; readonly children: ReactNode },
  WebAppErrorState
> {
  override state: WebAppErrorState = {
    failed: false,
    appError: null,
    telemetry: null,
    reloading: false,
  };

  static getDerivedStateFromError(error: unknown): WebAppErrorState {
    // Redirect/not-found and other framework control flow are not app defects.
    unstable_rethrow(error);
    return { failed: true, appError: null, telemetry: null, reloading: false };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.setState(captureWebAppError(error, 'window', info.componentStack));
  }

  private reloadTimer: ReturnType<typeof setTimeout> | undefined;

  override componentWillUnmount(): void {
    clearTimeout(this.reloadTimer);
  }

  private readonly reload = (): void => {
    this.setState({ reloading: true });
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.setState({ reloading: false });
    }, RELOAD_SETTLE_MS);
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const { appError, telemetry, reloading } = this.state;
    return (
      <ErrorFallback
        layout="fill"
        message="Couldn't load this page."
        recoveryLabel="Reload page"
        recoveringLabel="Reloading page…"
        onRecover={this.reload}
        recovering={reloading}
        testId="web-app-error"
        presentation={appError ? presentAppError(appError, {}) : null}
        reportAction={
          appError ? (
            <ReportThisAction
              error={appError}
              appName={this.props.appName}
              {...(telemetry ? { telemetry } : {})}
              variant="secondary"
            />
          ) : undefined
        }
      />
    );
  }
}
