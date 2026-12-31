import type { JSX } from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  FeedbackReportDialog,
  type FeedbackDialogReportType,
} from '@canopy/ui-app';
import { brandText } from '@/lib/brand';

interface FeedbackModalProps {
  onClose: () => void;
  initialReportType?: FeedbackDialogReportType;
}

export function FeedbackModal({
  onClose,
  initialReportType,
}: FeedbackModalProps): JSX.Element | null {
  const client = useCanopyClient();
  if (!client.feedback) return null;
  return (
    <FeedbackReportDialog
      appName={brandText.appName}
      client={client.feedback}
      diagnosticsSupported={client.capabilities.feedbackDiagnostics === true}
      onClose={onClose}
      {...(initialReportType ? { initialReportType } : {})}
    />
  );
}
