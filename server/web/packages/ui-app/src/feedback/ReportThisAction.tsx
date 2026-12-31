'use client';

import { useEffect, useMemo, useState, type JSX } from 'react';
import type { AppError } from '@canopy/protocol/app-errors';
import {
  toFeedbackReportError,
  type FeedbackReportError,
  type FeedbackReportTelemetry,
} from '@canopy/protocol/feedback-report';
import type { CanopyClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { Button, type ButtonSize } from '@canopy/ui-shared/components';
import { FeedbackReportDialog } from './FeedbackReportDialogEntry';
import { ReportActionBoundary } from './ReportActionBoundary';
import { recordReportUnavailable } from '@canopy/ui-shared/lib';

export { ReportActionBoundary };

export interface ReportThisActionProps {
  readonly error: AppError;
  readonly appName: string;
  readonly telemetry?: FeedbackReportTelemetry;
  readonly size?: ButtonSize;
  readonly variant?: 'ghost' | 'secondary';
}

export function ReportThisAction(props: ReportThisActionProps): JSX.Element {
  return (
    <ReportActionBoundary
      key={props.error.referenceId}
      referenceId={props.error.referenceId}
    >
      <ReportThisButton {...props} />
    </ReportActionBoundary>
  );
}

function useReportAvailability(error: AppError): {
  readonly feedback: NonNullable<CanopyClient['feedback']>;
  readonly reportError: FeedbackReportError;
  readonly diagnosticsSupported: boolean;
} | null {
  const client = useOptionalCanopyClient();
  const { reportError, threw } = useMemo(() => {
    try {
      return { reportError: toFeedbackReportError(error), threw: false };
    } catch {
      return { reportError: null, threw: true };
    }
  }, [error]);
  const unreportable = threw && error.kind === 'defect';
  const { referenceId } = error;
  useEffect(() => {
    if (unreportable) recordReportUnavailable(referenceId);
  }, [unreportable, referenceId]);
  const feedback =
    client?.capabilities.feedbackReports === true ? client.feedback : undefined;
  if (error.kind !== 'defect' || !feedback || !reportError) return null;
  return {
    feedback,
    reportError,
    diagnosticsSupported: client?.capabilities.feedbackDiagnostics === true,
  };
}

export function useCanReportError(error: AppError): boolean {
  return useReportAvailability(error) !== null;
}

export interface ReportThisDialogProps {
  readonly error: AppError;
  readonly appName: string;
  readonly telemetry?: FeedbackReportTelemetry;
  readonly ownerDocument?: Document | undefined;
  readonly onClose: () => void;
}

export function ReportThisDialog({
  error,
  appName,
  telemetry,
  ownerDocument,
  onClose,
}: ReportThisDialogProps): JSX.Element | null {
  const availability = useReportAvailability(error);
  if (!availability) return null;
  return (
    <FeedbackReportDialog
      appName={appName}
      client={availability.feedback}
      diagnosticsSupported={availability.diagnosticsSupported}
      error={availability.reportError}
      {...(telemetry ? { telemetry } : {})}
      ownerDocument={ownerDocument}
      onClose={onClose}
    />
  );
}

function ReportThisButton({
  error,
  appName,
  telemetry,
  size = 'sm',
  variant = 'ghost',
}: ReportThisActionProps): JSX.Element | null {
  const canReport = useCanReportError(error);
  const [openIn, setOpenIn] = useState<Document | null>(null);
  if (!canReport) return null;
  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        aria-haspopup="dialog"
        onClick={(event): void => setOpenIn(event.currentTarget.ownerDocument)}
        data-testid="report-this-action"
      >
        Report this
      </Button>
      {openIn ? (
        <ReportThisDialog
          error={error}
          appName={appName}
          {...(telemetry ? { telemetry } : {})}
          ownerDocument={openIn}
          onClose={(): void => setOpenIn(null)}
        />
      ) : null}
    </>
  );
}
