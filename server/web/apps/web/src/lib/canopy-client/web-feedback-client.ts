import {
  encodeFeedbackReportError,
  FEEDBACK_OUTCOME_UNKNOWN_CODE,
  FeedbackOutcomeUnknownError,
  FeedbackSubmissionConflictError,
  FeedbackReportResultSchema,
  type FeedbackReportClient,
  type FeedbackReportSubmission,
  type FeedbackReportResult,
  type FeedbackReportErrorWire,
  type FeedbackReportTelemetry,
} from '@canopy/protocol/feedback-report';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { isChatRoutePathname } from '@/lib/chat-route';
import { readWebFeedbackChatContext } from './web-feedback-context';

export interface WebFeedbackReportBody {
  type: FeedbackReportSubmission['type'];
  description: string;
  title?: string;
  context: FeedbackReportSubmission['context'];
  attachDiagnostics: false;
  submissionId?: string;
  error?: FeedbackReportErrorWire;
  telemetry?: FeedbackReportTelemetry;
}

export const FEEDBACK_REPORTS_PATH = '/v1/feedback/reports';

const SUBMIT_ERROR_FALLBACK =
  'Could not submit your feedback. Please try again.';

export function buildWebFeedbackReportBody(
  submission: FeedbackReportSubmission,
): WebFeedbackReportBody {
  return {
    type: submission.type,
    description: submission.description,
    ...(submission.title ? { title: submission.title } : {}),
    context: submission.context,
    attachDiagnostics: false,
    ...(submission.submissionId
      ? { submissionId: submission.submissionId }
      : {}),
    ...(submission.error
      ? { error: encodeFeedbackReportError(submission.error) }
      : {}),
    ...(submission.telemetry ? { telemetry: submission.telemetry } : {}),
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function submitWebFeedback(
  submission: FeedbackReportSubmission,
): Promise<FeedbackReportResult> {
  const body = JSON.stringify(buildWebFeedbackReportBody(submission));
  let response: Response;
  try {
    response = await fetchBackendUrl(FEEDBACK_REPORTS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  } catch {
    throw new FeedbackOutcomeUnknownError();
  }
  const data = await readJson(response);
  if (!response.ok) {
    if (isRecord(data) && data.code === FEEDBACK_OUTCOME_UNKNOWN_CODE)
      throw new FeedbackOutcomeUnknownError();
    if (response.status === 409) throw new FeedbackSubmissionConflictError();
    throw new Error(
      isRecord(data) && typeof data.error === 'string' && data.error.length > 0
        ? data.error
        : SUBMIT_ERROR_FALLBACK,
    );
  }
  if (
    !isRecord(data) ||
    typeof data.reportId !== 'string' ||
    data.reportId.trim().length === 0
  )
    throw new FeedbackOutcomeUnknownError();
  const parsed = FeedbackReportResultSchema.safeParse(data);
  return parsed.success ? parsed.data : {};
}

export const webFeedbackClient: FeedbackReportClient = {
  diagnosticTextVisibility: 'download-only',
  draft: () =>
    Promise.resolve({
      context: {
        activePage: window.location.pathname,
        platform: 'web',
        ...(isChatRoutePathname(window.location.pathname)
          ? readWebFeedbackChatContext()
          : {}),
        ...(process.env.NEXT_PUBLIC_CANOPY_VERSION
          ? { appVersion: process.env.NEXT_PUBLIC_CANOPY_VERSION }
          : {}),
      },
    }),
  submit: submitWebFeedback,
};
