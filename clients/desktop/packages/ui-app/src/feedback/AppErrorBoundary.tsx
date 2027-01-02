'use client';

import { Component, type ErrorInfo, type JSX, type ReactNode } from 'react';
import {
  getAppErrorThrownType,
  type AppError,
  type AppErrorPresentation,
  type AppErrorThrownType,
} from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import {
  ErrorFallback,
  type ErrorFallbackProps,
} from '@canopy/ui-shared/components';
import { ReportActionBoundary } from './ReportActionBoundary';

export interface AppErrorBoundaryCapture {
  readonly appError: AppError | null;
  readonly telemetry: FeedbackReportTelemetry | null;
}

export type AppErrorBoundaryContext = Readonly<Record<string, string>>;

export interface AppErrorBoundaryHost {
  capture(
    error: unknown,
    info: ErrorInfo,
    context: AppErrorBoundaryContext | undefined,
    thrownType?: AppErrorThrownType,
  ): AppErrorBoundaryCapture;
  present(
    appError: AppError,
  ): Pick<AppErrorPresentation, 'referenceId' | 'rawDetail'>;
  renderReportAction(
    appError: AppError,
    telemetry: FeedbackReportTelemetry | null,
  ): ReactNode;
  rethrow?(error: unknown): void;
}

export interface AppErrorBoundaryProps extends Pick<
  ErrorFallbackProps,
  | 'layout'
  | 'message'
  | 'recoveryLabel'
  | 'recoveringLabel'
  | 'minHeight'
  | 'testId'
> {
  readonly children: ReactNode;
  readonly host?: AppErrorBoundaryHost | undefined;
  readonly resetKey?: string | number | undefined;
  readonly context?: AppErrorBoundaryContext | undefined;
  readonly renderFrame?: ((fallback: JSX.Element) => ReactNode) | undefined;
  readonly onRecover?: (() => void | Promise<void>) | undefined;
  readonly recoveryReplacesDocument?: boolean | undefined;
}

interface AppErrorBoundaryState {
  readonly failed: boolean;
  readonly failure: unknown;
  readonly captured: AppErrorBoundaryCapture | null;
  readonly recovering: boolean;
  readonly resetKey: string | number | undefined;
}

function normalizeThrown(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? value
    : new Error('A non-error value was thrown during render');
}

function ReportActionSlot({
  host,
  appError,
  telemetry,
}: {
  readonly host: AppErrorBoundaryHost;
  readonly appError: AppError;
  readonly telemetry: FeedbackReportTelemetry | null;
}): ReactNode {
  return host.renderReportAction(appError, telemetry);
}

function PresentationSlot({
  host,
  appError,
  display,
}: {
  readonly host: AppErrorBoundaryHost;
  readonly appError: AppError;
  readonly display: ErrorFallbackProps;
}): JSX.Element {
  return <ErrorFallback {...display} presentation={host.present(appError)} />;
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  private attempt: symbol | null = null;

  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = {
      failed: false,
      failure: undefined,
      captured: null,
      recovering: false,
      resetKey: props.resetKey,
    };
  }

  static getDerivedStateFromError(
    failure: unknown,
  ): Partial<AppErrorBoundaryState> {
    return { failed: true, failure, captured: null, recovering: false };
  }

  static getDerivedStateFromProps(
    props: AppErrorBoundaryProps,
    state: AppErrorBoundaryState,
  ): Partial<AppErrorBoundaryState> | null {
    if (props.resetKey === state.resetKey) return null;
    return {
      resetKey: props.resetKey,
      failed: false,
      failure: undefined,
      captured: null,
      recovering: false,
    };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    this.attempt = null;
    const { host, context } = this.props;
    if (!host) return;
    let captured: AppErrorBoundaryCapture | null = null;
    try {
      const thrownType = getAppErrorThrownType(error);
      captured = host.capture(
        normalizeThrown(error),
        info,
        context,
        thrownType,
      );
    } catch {}
    this.setState({ captured });
  }

  override componentDidUpdate(previous: AppErrorBoundaryProps): void {
    if (previous.resetKey !== this.props.resetKey) this.attempt = null;
  }

  override componentWillUnmount(): void {
    this.attempt = null;
  }

  private clearFailure(): void {
    this.setState({
      failed: false,
      failure: undefined,
      captured: null,
      recovering: false,
    });
  }

  private readonly handleRecover = (): void => {
    const { onRecover, recoveryReplacesDocument } = this.props;
    if (!onRecover) {
      this.clearFailure();
      return;
    }
    if (this.attempt !== null) return;
    const attempt = Symbol('recovery');
    this.attempt = attempt;
    const settle = (succeeded: boolean): void => {
      if (this.attempt !== attempt) return;
      this.attempt = null;
      if (succeeded && recoveryReplacesDocument !== true) this.clearFailure();
      else this.setState({ recovering: false });
    };
    let result: void | Promise<void>;
    try {
      result = onRecover();
    } catch {
      settle(false);
      return;
    }
    if (result === undefined) {
      settle(true);
      return;
    }
    this.setState({ recovering: true });
    Promise.resolve(result).then(
      () => settle(true),
      () => settle(false),
    );
  };

  override render(): ReactNode {
    const { children, host, renderFrame } = this.props;
    const { failed, failure, captured, recovering } = this.state;
    if (!failed) return children;

    host?.rethrow?.(failure);

    const {
      layout,
      message,
      recoveryLabel,
      recoveringLabel,
      minHeight,
      testId,
    } = this.props;
    const appError = captured?.appError ?? null;
    const display: ErrorFallbackProps = {
      layout,
      message,
      recoveryLabel,
      recoveringLabel,
      minHeight,
      testId,
      onRecover: this.handleRecover,
      recovering,
      reportAction:
        host && appError ? (
          <ReportActionBoundary
            key={appError.referenceId}
            referenceId={appError.referenceId}
          >
            <ReportActionSlot
              host={host}
              appError={appError}
              telemetry={captured?.telemetry ?? null}
            />
          </ReportActionBoundary>
        ) : undefined,
    };
    const fallback =
      host && appError ? (
        <ReportActionBoundary
          key={appError.referenceId}
          referenceId={appError.referenceId}
          fallback={<ErrorFallback {...display} />}
        >
          <PresentationSlot host={host} appError={appError} display={display} />
        </ReportActionBoundary>
      ) : (
        <ErrorFallback {...display} />
      );
    return renderFrame ? renderFrame(fallback) : fallback;
  }
}
