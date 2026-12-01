import { createHash, randomUUID } from 'node:crypto';
import { createReportReferenceId } from '@canopy/protocol/app-errors';
import { prisma } from '@/lib/prisma';
import type { FeedbackReportRequestBody } from './feedback-contracts';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Keyed by authenticated account, never by the occurrence's ERR reference. */
export async function reserveFeedbackSubmission(
  ownerExternalId: string,
  request: FeedbackReportRequestBody,
) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { externalId: ownerExternalId },
    select: { id: true },
  });
  // Attachment retries may explicitly prepare a new snapshot after expiry or
  // opt out. Those choices must resume the same filed issue; only changes to
  // its report content conflict with this per-intent key.
  const { attachDiagnostics, diagnosticsSizeBytes, ...reportContent } = request;
  void attachDiagnostics;
  void diagnosticsSizeBytes;
  const fingerprint = createHash('sha256')
    .update(canonicalJson(reportContent))
    .digest('hex');
  const submissionId = request.submissionId ?? randomUUID();
  const receipt = await prisma.feedbackReportSubmission.upsert({
    where: { userId_submissionId: { userId: user.id, submissionId } },
    create: {
      userId: user.id,
      submissionId,
      fingerprint,
      referenceId: request.error?.referenceId ?? createReportReferenceId(),
    },
    update: {},
  });
  return receipt.fingerprint === fingerprint ? receipt : undefined;
}

export function completeFeedbackSubmission(
  reportId: string,
  issueIdentifier: string,
  issueUrl: string,
) {
  return prisma.feedbackReportSubmission.update({
    where: { externalId: reportId },
    data: { issueIdentifier, issueUrl },
  });
}

export function ownFeedbackSubmission(
  ownerExternalId: string,
  reportId: string,
) {
  return prisma.feedbackReportSubmission.findFirst({
    where: { externalId: reportId, user: { externalId: ownerExternalId } },
  });
}

export function completeFeedbackDiagnostics(reportId: string) {
  return prisma.feedbackReportSubmission.update({
    where: { externalId: reportId },
    data: { attachmentCommitted: true },
  });
}
