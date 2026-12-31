import {
  FEEDBACK_REPORT_TYPES,
  MAX_FEEDBACK_DESCRIPTION_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
  FeedbackReportErrorWireSchema,
  FeedbackReportTelemetrySchema,
  type FeedbackReportError,
  type FeedbackReportTelemetry,
  type FeedbackReportType,
} from '@canopy/protocol/feedback-report';
import { z } from 'zod';
export {
  FEEDBACK_REPORT_TYPES,
  MAX_FEEDBACK_DESCRIPTION_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
};
export type { FeedbackReportType };

const DERIVED_TITLE_LENGTH = 80;

export interface FeedbackReportRequestBody {
  type: FeedbackReportType;
  title?: string;
  description: string;
  context?: Record<string, unknown>;
  attachDiagnostics: boolean;
  diagnosticsSizeBytes?: number;
  error?: FeedbackReportError;
  telemetry?: FeedbackReportTelemetry;
  submissionId?: string;
}

export interface FeedbackReportResponseBody {
  referenceId: string;
  diagnosticsStatus: 'not-requested' | 'pending' | 'attached' | 'unavailable';
  reportId: string;
  issueIdentifier: string;
  issueUrl: string;
  uploadUrl?: string;
  filePath?: string;
}

export interface FeedbackAttachmentCommitRequestBody {
  reportId: string;
  filePath: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFeedbackReportType(value: unknown): value is FeedbackReportType {
  return (
    typeof value === 'string' &&
    FEEDBACK_REPORT_TYPES.some((type) => type === value)
  );
}

export function validateFeedbackReportBody(
  body: unknown,
): ValidationResult<FeedbackReportRequestBody> {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  if (!isFeedbackReportType(body.type)) {
    return { ok: false, error: 'Invalid feedback report type.' };
  }

  if (typeof body.description !== 'string' || body.description.trim() === '') {
    return { ok: false, error: 'Feedback description is required.' };
  }
  if (body.description.length > MAX_FEEDBACK_DESCRIPTION_LENGTH) {
    return { ok: false, error: 'Feedback description is too long.' };
  }

  if (
    body.title !== undefined &&
    (typeof body.title !== 'string' ||
      body.title.length > MAX_FEEDBACK_TITLE_LENGTH)
  ) {
    return { ok: false, error: 'Feedback title is invalid.' };
  }

  if (body.context !== undefined && !isRecord(body.context)) {
    return { ok: false, error: 'Feedback context must be an object.' };
  }

  if (typeof body.attachDiagnostics !== 'boolean') {
    return { ok: false, error: 'attachDiagnostics must be a boolean.' };
  }

  if (
    body.diagnosticsSizeBytes !== undefined &&
    (typeof body.diagnosticsSizeBytes !== 'number' ||
      !Number.isSafeInteger(body.diagnosticsSizeBytes) ||
      body.diagnosticsSizeBytes <= 0)
  ) {
    return {
      ok: false,
      error: 'diagnosticsSizeBytes must be a positive number.',
    };
  }

  const error =
    body.error === undefined
      ? undefined
      : FeedbackReportErrorWireSchema.safeParse(body.error);
  if (error && !error.success)
    return { ok: false, error: 'Invalid feedback error or encoded detail.' };
  const telemetry =
    body.telemetry === undefined
      ? undefined
      : FeedbackReportTelemetrySchema.safeParse(body.telemetry);
  if (telemetry && !telemetry.success)
    return { ok: false, error: 'Invalid feedback telemetry.' };
  const submissionId =
    body.submissionId === undefined
      ? undefined
      : z.string().uuid().safeParse(body.submissionId);
  if (submissionId && !submissionId.success)
    return { ok: false, error: 'Invalid feedback submission ID.' };

  return {
    ok: true,
    value: {
      type: body.type,
      ...(error?.success ? { error: error.data } : {}),
      ...(telemetry?.success ? { telemetry: telemetry.data } : {}),
      ...(submissionId?.success ? { submissionId: submissionId.data } : {}),
      description: body.description,
      attachDiagnostics: body.attachDiagnostics,
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(isRecord(body.context) ? { context: body.context } : {}),
      ...(typeof body.diagnosticsSizeBytes === 'number'
        ? { diagnosticsSizeBytes: body.diagnosticsSizeBytes }
        : {}),
    },
  };
}

export function validateFeedbackAttachmentCommitBody(
  body: unknown,
): ValidationResult<FeedbackAttachmentCommitRequestBody> {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  if (
    typeof body.reportId !== 'string' ||
    !z.string().uuid().safeParse(body.reportId).success
  ) {
    return { ok: false, error: 'reportId is required.' };
  }
  if (typeof body.filePath !== 'string' || body.filePath.trim() === '') {
    return { ok: false, error: 'filePath is required.' };
  }
  return {
    ok: true,
    value: { reportId: body.reportId, filePath: body.filePath },
  };
}

function normalizeTitleText(text: string): string {
  return text
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function deriveFeedbackTitle(
  type: FeedbackReportType,
  description: string,
  explicitTitle?: string,
): string {
  const explicit = normalizeTitleText(explicitTitle ?? '');
  if (explicit) {
    return explicit;
  }
  const firstLine = description
    .split('\n')
    .map(normalizeTitleText)
    .find((line) => line.length > 0);
  const prefix = type === 'bug' ? 'Bug' : 'Idea';
  if (!firstLine) {
    return `${prefix}: feedback report`;
  }
  const condensed =
    firstLine.length > DERIVED_TITLE_LENGTH
      ? `${firstLine.slice(0, DERIVED_TITLE_LENGTH - 1).trimEnd()}…`
      : firstLine;
  return `${prefix}: ${condensed}`;
}
