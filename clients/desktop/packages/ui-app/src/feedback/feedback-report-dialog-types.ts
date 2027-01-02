import type { JSX } from 'react';
import type {
  FeedbackReportClient,
  FeedbackReportDraft,
  FeedbackReportError,
  FeedbackReportTelemetry,
} from '@canopy/protocol/feedback-report';
import type { FeedbackDialogReportType } from './FeedbackDialog';

export interface FeedbackReportDialogProps {
  readonly appName: string;
  readonly client: FeedbackReportClient;
  readonly diagnosticsSupported: boolean;
  readonly onClose: () => void;
  readonly initialReportType?: FeedbackDialogReportType;
  readonly error?: FeedbackReportError;
  readonly telemetry?: FeedbackReportTelemetry;
  readonly ownerDocument?: Document | undefined;
}

export type DraftState =
  | { status: 'loading' }
  | { status: 'ready'; draft: FeedbackReportDraft }
  | { status: 'unavailable' };

export interface FeedbackReportDialogContentProps extends FeedbackReportDialogProps {
  readonly openingDraft?: Promise<DraftState>;
  readonly recentError?: FeedbackReportError | undefined;
}

export type FeedbackReportDialogComponent = (
  props: FeedbackReportDialogContentProps,
) => JSX.Element;
