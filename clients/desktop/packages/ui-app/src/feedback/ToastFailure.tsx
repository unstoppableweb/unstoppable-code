'use client';

import type { JSX, MouseEvent, PointerEvent } from 'react';
import type { AppError } from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import { AppErrorDetails, Button } from '@canopy/ui-shared/components';
import { ReportActionBoundary, useCanReportError } from './ReportThisAction';

export interface ToastFailureReport {
  readonly error: AppError;
  readonly telemetry?: FeedbackReportTelemetry;
}

const keepFromCard = (
  event: MouseEvent<HTMLElement> | PointerEvent<HTMLElement>,
): void => {
  event.stopPropagation();
};

export function ToastFailureReference({
  error,
}: {
  readonly error: AppError;
}): JSX.Element | null {
  if (error.kind === 'input') return null;
  return (
    <div
      className="pt-1"
      onClick={keepFromCard}
      onPointerDown={keepFromCard}
      data-testid="toast-failure-reference"
    >
      <AppErrorDetails
        presentation={{ referenceId: error.referenceId }}
        dataTestId="toast-failure-details"
      />
    </div>
  );
}

export interface ToastFailureReportButtonProps {
  readonly error: AppError;
  readonly telemetry?: FeedbackReportTelemetry;
  readonly onReport: (report: ToastFailureReport) => void;
}

export function ToastFailureReportButton(
  props: ToastFailureReportButtonProps,
): JSX.Element {
  return (
    <ReportActionBoundary
      key={props.error.referenceId}
      referenceId={props.error.referenceId}
    >
      <ReportButton {...props} />
    </ReportActionBoundary>
  );
}

function ReportButton({
  error,
  telemetry,
  onReport,
}: ToastFailureReportButtonProps): JSX.Element | null {
  if (!useCanReportError(error)) return null;
  return (
    <Button
      size="sm"
      aria-haspopup="dialog"
      data-testid="toast-failure-report"
      onClick={(event): void => {
        event.stopPropagation();
        onReport({ error, ...(telemetry ? { telemetry } : {}) });
      }}
    >
      Report this
    </Button>
  );
}
