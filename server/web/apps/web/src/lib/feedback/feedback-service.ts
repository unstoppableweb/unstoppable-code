import { FEEDBACK_OUTCOME_UNKNOWN_CODE } from '@canopy/protocol/feedback-report';
import { buildFeedbackIssueDescription } from './feedback-description';
import {
  reserveFeedbackSubmission,
  completeFeedbackSubmission,
  ownFeedbackSubmission,
  completeFeedbackDiagnostics,
} from './feedback-submissions';
import { basename } from 'node:path';
import { loggerFor } from '@/lib/logger';
import {
  MAX_FEEDBACK_UPLOAD_BYTES,
  isOwnFeedbackPath,
} from '@/lib/uploads/gcs-config';
import {
  createSignedFeedbackUploadUrl,
  downloadFeedbackObject,
} from '@/lib/uploads/gcs-storage';
import {
  deriveFeedbackTitle,
  MAX_FEEDBACK_TITLE_LENGTH,
  type FeedbackAttachmentCommitRequestBody,
  type FeedbackReportRequestBody,
  type FeedbackReportResponseBody,
} from '@/lib/feedback/feedback-contracts';
import { LinearFeedbackClient } from '@/lib/feedback/linear-client';

const logger = loggerFor('feedback-service');

export interface FeedbackReporter {
  externalId: string;
  email?: string;
}

export type FeedbackServiceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
      submissionId?: string;
    };

/**
 * Create a feedback report: file a Linear issue and, when diagnostics are
 * requested and within the size cap, issue a signed upload URL for the zip.
 * Returns a typed failure (never throws) so the thin route handler can map it to
 * a status code.
 */
export async function createFeedbackReport(params: {
  reporter: FeedbackReporter;
  request: FeedbackReportRequestBody;
}): Promise<FeedbackServiceResult<FeedbackReportResponseBody>> {
  const linear = LinearFeedbackClient.fromEnv();
  if (!linear) {
    return {
      ok: false,
      status: 503,
      error: 'Feedback submission is not currently available.',
    };
  }

  const { reporter, request } = params;
  let receipt: Awaited<ReturnType<typeof reserveFeedbackSubmission>>;
  try {
    receipt = await reserveFeedbackSubmission(reporter.externalId, request);
  } catch {
    return {
      ok: false,
      status: 503,
      error: 'Feedback retry tracking is unavailable. Please try again.',
    };
  }
  if (!receipt)
    return {
      ok: false,
      status: 409,
      error: 'This submission ID was already used for different feedback.',
    };
  const prefix = `[${receipt.referenceId}] `;
  const title =
    prefix +
    deriveFeedbackTitle(request.type, request.description, request.title).slice(
      0,
      MAX_FEEDBACK_TITLE_LENGTH - prefix.length,
    );
  const description = await buildFeedbackIssueDescription(
    request,
    receipt.referenceId,
  );

  let issue: Awaited<ReturnType<LinearFeedbackClient['createFeedbackIssue']>>;
  try {
    issue =
      receipt.issueIdentifier && receipt.issueUrl
        ? {
            issueId: receipt.externalId,
            issueIdentifier: receipt.issueIdentifier,
            url: receipt.issueUrl,
          }
        : await linear.createFeedbackIssue({
            issueId: receipt.externalId,
            type: request.type,
            title,
            description,
            reporterEmail: reporter.email,
          });
  } catch {
    logger.error('Failed to create Linear feedback issue', {
      reportId: receipt.externalId,
    });
    return {
      ok: false,
      status: 502,
      code: FEEDBACK_OUTCOME_UNKNOWN_CODE,
      submissionId: receipt.submissionId,
      error:
        'The report outcome is unknown. Try again with the same submission ID.',
    };
  }

  try {
    await completeFeedbackSubmission(
      receipt.externalId,
      issue.issueIdentifier,
      issue.url,
    );
  } catch {
    return {
      ok: false,
      status: 503,
      code: FEEDBACK_OUTCOME_UNKNOWN_CODE,
      submissionId: receipt.submissionId,
      error:
        'The report was filed but confirmation failed. Try again with the same submission ID.',
    };
  }

  const response: FeedbackReportResponseBody = {
    referenceId: receipt.referenceId,
    diagnosticsStatus: receipt.attachmentCommitted
      ? 'attached'
      : request.attachDiagnostics
        ? 'unavailable'
        : 'not-requested',
    reportId: issue.issueId,
    issueIdentifier: issue.issueIdentifier,
    issueUrl: issue.url,
  };

  if (!receipt.attachmentCommitted && shouldIssueUploadUrl(request)) {
    try {
      const signed = await createSignedFeedbackUploadUrl({
        ownerExternalId: reporter.externalId,
        reportId: issue.issueId,
        size: request.diagnosticsSizeBytes ?? 0,
      });
      response.uploadUrl = signed.uploadUrl;
      response.filePath = signed.filePath;
      response.diagnosticsStatus = 'pending';
    } catch (error) {
      // Diagnostics attachment is best-effort: the issue is already filed, so a
      // signing failure just omits the upload target.
      logger.warn('Failed to create feedback diagnostics upload URL', {
        error,
      });
    }
  }

  return { ok: true, value: response };
}

/**
 * Commit a previously uploaded diagnostics zip by downloading it from the
 * quarantine bucket and attaching it to the Linear issue.
 */
export async function commitFeedbackAttachment(params: {
  reporter: FeedbackReporter;
  request: FeedbackAttachmentCommitRequestBody;
}): Promise<FeedbackServiceResult<{ ok: true }>> {
  const linear = LinearFeedbackClient.fromEnv();
  if (!linear) {
    return {
      ok: false,
      status: 503,
      error: 'Feedback submission is not currently available.',
    };
  }

  const { reporter, request } = params;
  // Verify the object both belongs to the caller and was minted for this exact
  // report, so a caller cannot attach a diagnostics zip to a Linear issue they
  // do not own by supplying a foreign `reportId`.
  if (
    !isOwnFeedbackPath(request.filePath, reporter.externalId, request.reportId)
  ) {
    return { ok: false, status: 403, error: 'Diagnostics object not owned.' };
  }

  try {
    const receipt = await ownFeedbackSubmission(
      reporter.externalId,
      request.reportId,
    );
    if (receipt?.attachmentCommitted) return { ok: true, value: { ok: true } };
    const bytes = await downloadFeedbackObject(request.filePath);
    await linear.attachDiagnostics({
      issueId: request.reportId,
      ...(receipt ? { attachmentId: receipt.attachmentId } : {}),
      bytes,
      filename: basename(request.filePath) || 'diagnostics.zip',
    });
    if (receipt) await completeFeedbackDiagnostics(request.reportId);
  } catch (error) {
    logger.error('Failed to attach feedback diagnostics', { error });
    return {
      ok: false,
      status: 502,
      error: 'Failed to attach diagnostics to the feedback report.',
    };
  }

  return { ok: true, value: { ok: true } };
}

function shouldIssueUploadUrl(request: FeedbackReportRequestBody): boolean {
  return (
    request.attachDiagnostics &&
    typeof request.diagnosticsSizeBytes === 'number' &&
    request.diagnosticsSizeBytes > 0 &&
    request.diagnosticsSizeBytes <= MAX_FEEDBACK_UPLOAD_BYTES
  );
}
