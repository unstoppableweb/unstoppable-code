import { createHash, randomUUID } from 'node:crypto';
import {
  encodeFeedbackReportError,
  FEEDBACK_OUTCOME_UNKNOWN_CODE,
  FeedbackOutcomeUnknownError,
  FeedbackReferenceIdSchema,
  FeedbackReportSubmissionSchema,
  FeedbackSubmissionConflictError,
  type FeedbackReportErrorWire,
  type FeedbackReportTelemetry,
} from '@canopy/protocol/feedback-report';
import {
  crashDumpNamesInFeedbackBundle,
  withFeedbackDiagnostics,
  releaseFeedbackDiagnostics,
} from './feedback-snapshots';
import { buildFeedbackPrepareRequest } from './feedback-scope';
import { readFile, rm } from 'node:fs/promises';
import {
  FEEDBACK_REPORT_TYPES,
  type FeedbackContextSnapshot,
  type FeedbackPrepareResponse,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResponse,
} from '@canopy/desktop-shared/types';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { worktreePublishedId } from '@canopy/core-runtime/node/w5/worktree-publication';
import {
  cleanupStaleTemporaryFeedbackBundles,
  CrashReportIncompleteError,
  listOwnCrashDumps,
  planCrashDumpBundle,
  prepareFeedbackBundle,
  releaseTemporaryFeedbackBundle,
} from './feedback-bundle';

const FEEDBACK_REPORTS_PATH = '/api/v1/feedback/reports';
const FEEDBACK_ATTACHMENT_COMMIT_PATH =
  '/api/v1/feedback/reports/attachment-commit';
const FEEDBACK_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

interface FeedbackReportCreatePayload {
  type: FeedbackSubmitRequest['type'];
  title?: string;
  description: string;
  context: FeedbackContextSnapshot;
  attachDiagnostics: boolean;
  diagnosticsSizeBytes?: number;
  error?: FeedbackReportErrorWire;
  telemetry?: FeedbackReportTelemetry;
  submissionId?: string;
}

interface FeedbackReportCreateResponse {
  reportId: string;
  referenceId?: string;
  diagnosticsStatus?: FeedbackSubmitResponse['diagnosticsStatus'];
  uploadUrl?: string;
  filePath?: string;
}

interface FeedbackAttachmentCommitResponse {
  ok: boolean;
}

const inFlight = new Map<
  string,
  { fingerprint: string; promise: Promise<FeedbackSubmitResponse> }
>();

export function submitFeedback(
  request: FeedbackSubmitRequest,
  options?: {
    owner: string;
    exact?: boolean;
    validateOwner?: () => Promise<void>;
  },
  recordSentCrashDumps?: (dumpNames: readonly string[]) => Promise<void>,
): Promise<FeedbackSubmitResponse> {
  const parsed = FeedbackReportSubmissionSchema.parse(request);
  if (options?.exact && !parsed.submissionId)
    throw new Error('A submission ID is required.');
  if (
    options?.exact &&
    parsed.includeDiagnostics &&
    !parsed.diagnosticsSnapshotId
  )
    throw new Error('Prepare a diagnostics preview before sending.');
  const key =
    parsed.submissionId && options
      ? `${options.owner}:${parsed.submissionId}`
      : undefined;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(parsed))
    .digest('hex');
  const existing = key ? inFlight.get(key) : undefined;
  if (existing) {
    if (existing.fingerprint !== fingerprint)
      throw new FeedbackSubmissionConflictError();
    return existing.promise;
  }
  if (key && inFlight.size >= 100)
    throw new Error('Too many feedback submissions are pending.');
  const promise =
    parsed.includeDiagnostics && parsed.diagnosticsSnapshotId
      ? withFeedbackDiagnostics(
          options?.owner ?? '',
          parsed.diagnosticsSnapshotId,
          async (path, metadata) => {
            const result = await submitPreparedFeedback(
              parsed,
              { path, sizeBytes: metadata.sizeBytes },
              options?.validateOwner,
              recordSentCrashDumps,
            );
            if (result.diagnosticsStatus === 'attached')
              await releaseFeedbackDiagnostics(
                options?.owner ?? '',
                parsed.diagnosticsSnapshotId ?? '',
              );
            return result;
          },
          {
            context: parsed.context,
            ...(parsed.error ? { error: parsed.error } : {}),
            ...(parsed.includeCrashReport === true
              ? { includeCrashReport: true }
              : {}),
          },
        )
      : submitPreparedFeedback(
          parsed,
          undefined,
          options?.validateOwner,
          recordSentCrashDumps,
        );
  if (key) {
    inFlight.set(key, { fingerprint, promise });
    void promise.then(
      (result) => {
        if (
          result.diagnosticsStatus === 'unavailable' ||
          result.diagnosticsStatus === 'pending'
        )
          inFlight.delete(key);
        else {
          const timer = setTimeout(() => inFlight.delete(key), 30 * 60 * 1000);
          timer.unref();
        }
      },
      () => inFlight.delete(key),
    );
  }
  return promise;
}

async function submitPreparedFeedback(
  request: FeedbackSubmitRequest,
  snapshot?: { path: string; sizeBytes: number },
  validateOwner?: () => Promise<void>,
  recordSentCrashDumps?: (dumpNames: readonly string[]) => Promise<void>,
): Promise<FeedbackSubmitResponse> {
  validateSubmitRequest(request);

  await validateOwner?.();
  const credentialContext = await resolveCanopyCloudCredentialContext();
  const description = request.description.trim();
  const title = request.title?.trim();

  let bundlePath = snapshot?.path;
  let bundleSizeBytes = snapshot?.sizeBytes;
  if (request.includeDiagnostics && !snapshot) {
    await cleanupStaleTemporaryFeedbackBundles().catch(() => undefined);
    try {
      const prepareRequest = buildFeedbackPrepareRequest(request, description);
      const includeCrashDumps = request.includeCrashReport === true;
      let bundle = await prepareFeedbackBundle(prepareRequest, {
        destination: 'temp',
        includeCrashDumps,
      });
      if (includeCrashDumps && bundle.sizeBytes > FEEDBACK_UPLOAD_MAX_BYTES) {
        await discardTemporaryBundle(bundle.absolutePath);
        bundle = await prepareFeedbackBundle(prepareRequest, {
          destination: 'temp',
          crashDumpsTooLarge: includeCrashDumps,
        });
      }
      if (bundle.sizeBytes > FEEDBACK_UPLOAD_MAX_BYTES) {
        await discardTemporaryBundle(bundle.absolutePath);
        bundle = await prepareFeedbackBundle(prepareRequest, {
          destination: 'temp',
          crashDumpsTooLarge: includeCrashDumps,
          bounded: true,
          oversizedRetryContext: request.context,
        });
      }
      bundlePath = bundle.absolutePath;
      bundleSizeBytes = bundle.sizeBytes;
    } catch (error) {
      logMainProcessWarn('Feedback diagnostics preparation failed', {
        category: preparationFailureCategory(error),
      });
    }
  }

  try {
    const createPayload: FeedbackReportCreatePayload = {
      type: request.type,
      submissionId: request.submissionId ?? randomUUID(),
      ...(request.error
        ? { error: encodeFeedbackReportError(request.error) }
        : {}),
      ...(request.telemetry ? { telemetry: request.telemetry } : {}),
      description,
      context:
        isNonEmptyString(request.context.workspaceId) &&
        isNonEmptyString(request.context.worktreeId)
          ? {
              ...request.context,
              worktreeId: worktreePublishedId(
                request.context.workspaceId,
                request.context.worktreeId,
              ),
            }
          : request.context,
      attachDiagnostics: request.includeDiagnostics && bundlePath !== undefined,
      ...(title && title.length > 0 ? { title } : {}),
      ...(bundleSizeBytes !== undefined
        ? { diagnosticsSizeBytes: bundleSizeBytes }
        : {}),
    };

    const created = await requestCanopyCloudJson<FeedbackReportCreateResponse>(
      FEEDBACK_REPORTS_PATH,
      {
        method: 'POST',
        credentialContext,
        beforeRequest: validateOwner,
        body: JSON.stringify(createPayload),
      },
    ).catch(throwSubmissionFailure);

    if (
      !created ||
      typeof created.reportId !== 'string' ||
      created.reportId.trim().length === 0
    )
      throw new FeedbackOutcomeUnknownError();

    let diagnosticsStatus =
      created.diagnosticsStatus ??
      (request.includeDiagnostics ? 'unavailable' : 'not-requested');
    if (
      bundlePath !== undefined &&
      created.uploadUrl !== undefined &&
      created.filePath !== undefined
    ) {
      diagnosticsStatus = await uploadAndCommitDiagnostics({
        bundlePath,
        credentialContext,
        validateOwner,
        uploadUrl: created.uploadUrl,
        filePath: created.filePath,
        reportId: created.reportId,
      });
    }
    if (
      diagnosticsStatus === 'attached' &&
      request.includeCrashReport === true &&
      bundlePath !== undefined &&
      recordSentCrashDumps
    )
      await crashDumpNamesInFeedbackBundle(bundlePath)
        .then(recordSentCrashDumps)
        .catch((error: unknown) => {
          logMainProcessWarn(
            'Could not record crash dumps sent with feedback',
            error,
          );
        });

    const referenceId = FeedbackReferenceIdSchema.safeParse(
      created.referenceId,
    );
    return {
      submitted: true,
      diagnosticsStatus,
      ...(referenceId.success ? { referenceId: referenceId.data } : {}),
    };
  } finally {
    if (bundlePath !== undefined && !snapshot) {
      await discardTemporaryBundle(bundlePath);
    }
  }
}

const CRASH_REPORT_TITLE = 'Crash report';

export interface CrashReportSubmission {
  readonly response: FeedbackSubmitResponse | null;
  readonly sentDumpNames: readonly string[];
  readonly tooLargeDumpNames: readonly string[];
}

export async function submitCrashReport(
  dumpNames: readonly string[],
  context: FeedbackContextSnapshot,
): Promise<CrashReportSubmission> {
  await cleanupStaleTemporaryFeedbackBundles().catch(() => undefined);
  const requested = new Set(dumpNames);
  const plan = planCrashDumpBundle(
    (await listOwnCrashDumps()).filter((dump) => requested.has(dump.name)),
  );
  const fitting = plan.selected.map((dump) => dump.name);
  const tooLargeDumpNames = plan.skipped
    .filter((skip) => skip.reason === 'too-large')
    .map((skip) => skip.name);
  if (fitting.length === 0)
    return { response: null, sentDumpNames: [], tooLargeDumpNames };
  const attempts =
    fitting.length > 1 ? [fitting, fitting.slice(0, 1)] : [fitting];
  const unsendable: string[] = [];
  for (const names of attempts) {
    const description = `Crash report sent from the prompt shown after ${names.length === 1 ? 'a crash' : `${names.length} crashes`}.`;
    let bundle: FeedbackPrepareResponse;
    try {
      bundle = await prepareFeedbackBundle(
        { description, area: 'overview' },
        { destination: 'temp', crashReport: { dumpNames: names } },
      );
    } catch (error: unknown) {
      if (!(error instanceof CrashReportIncompleteError)) throw error;
      if (names.length === 1) unsendable.push(...names);
      continue;
    }
    try {
      if (bundle.sizeBytes > FEEDBACK_UPLOAD_MAX_BYTES) {
        if (names.length === 1) unsendable.push(...names);
        continue;
      }
      const prepared = {
        path: bundle.absolutePath,
        sizeBytes: bundle.sizeBytes,
      };
      const submit = (submissionId: string): Promise<FeedbackSubmitResponse> =>
        submitPreparedFeedback(
          {
            type: 'bug',
            title: CRASH_REPORT_TITLE,
            description,
            context,
            includeDiagnostics: true,
            submissionId,
          },
          prepared,
        );
      const response = await submit(
        crashReportSubmissionId(names, context),
      ).catch((error: unknown) => {
        if (error instanceof FeedbackSubmissionConflictError)
          return submit(randomUUID());
        throw error;
      });
      return { response, sentDumpNames: names, tooLargeDumpNames };
    } finally {
      await discardTemporaryBundle(bundle.absolutePath);
    }
  }
  return {
    response: null,
    sentDumpNames: [],
    tooLargeDumpNames: [...tooLargeDumpNames, ...unsendable],
  };
}

function crashReportSubmissionId(
  dumpNames: readonly string[],
  context: FeedbackContextSnapshot,
): string {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'crash-report',
        context.appVersion ?? null,
        context.platform ?? null,
        [...dumpNames].sort(),
      ]),
    )
    .digest('hex');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function throwSubmissionFailure(error: unknown): never {
  if (error instanceof CanopyCloudClientError) {
    if (
      error.serverCode === FEEDBACK_OUTCOME_UNKNOWN_CODE ||
      error.code === 'network-error' ||
      error.code === 'invalid-response'
    )
      throw new FeedbackOutcomeUnknownError();
    if (error.status === 409) throw new FeedbackSubmissionConflictError();
  }
  throw error;
}

async function discardTemporaryBundle(bundlePath: string): Promise<void> {
  try {
    await rm(bundlePath, { force: true }).catch(() => undefined);
  } finally {
    releaseTemporaryFeedbackBundle(bundlePath);
  }
}

async function uploadAndCommitDiagnostics(params: {
  bundlePath: string;
  credentialContext: CanopyCloudCredentialContext;
  validateOwner?: () => Promise<void>;
  uploadUrl: string;
  filePath: string;
  reportId: string;
}): Promise<'attached' | 'unavailable'> {
  try {
    await params.validateOwner?.();
    const bytes = await readFile(params.bundlePath);
    const uploadResponse = await fetch(params.uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(bytes.byteLength),
      },
      body: bytes,
    });
    if (!uploadResponse.ok) return 'unavailable';
    const committed =
      await requestCanopyCloudJson<FeedbackAttachmentCommitResponse>(
        FEEDBACK_ATTACHMENT_COMMIT_PATH,
        {
          method: 'POST',
          credentialContext: params.credentialContext,
          beforeRequest: params.validateOwner,
          body: JSON.stringify({
            reportId: params.reportId,
            filePath: params.filePath,
          }),
        },
      );
    return committed.ok ? 'attached' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function validateSubmitRequest(request: FeedbackSubmitRequest): void {
  if (!FEEDBACK_REPORT_TYPES.includes(request.type)) {
    throw new Error(`Invalid feedback report type: ${request.type}`);
  }
  if (
    typeof request.description !== 'string' ||
    request.description.trim().length === 0
  ) {
    throw new Error('Feedback description is required');
  }
}

function preparationFailureCategory(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'missing';
    case 'EACCES':
    case 'EPERM':
      return 'inaccessible';
    case 'EMFILE':
    case 'ENFILE':
      return 'resource-limit';
    case 'ENOSPC':
    case 'EIO':
      return 'io';
    default:
      return 'unknown';
  }
}

function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0;
}
