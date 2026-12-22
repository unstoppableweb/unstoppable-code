import { CanopyOperationError } from '@canopy/core-runtime';
import type { ShareFailureStage } from '@canopy/protocol/sharing';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import {
  PackageAnalysisBlockedError,
  PackageAnalysisMissingError,
  ShareOperationError,
  ShareStageError,
  SkillSecretDetectedError,
} from '../sharing/share-operation-result';

function commitDetailRecord(
  details: unknown,
): Record<string, unknown> | undefined {
  if (
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details)
  ) {
    return undefined;
  }
  return { ...details };
}

function commitStageOf(
  detail: Record<string, unknown> | undefined,
): ShareFailureStage {
  const stage = detail?.['stage'];
  return stage === 'prepare' || stage === 'upload' || stage === 'commit'
    ? stage
    : 'prepare';
}

/**
 * A package receipt precedes publication of its parent. A lost upload reply
 * can be reported at commit, but the parent is still safe to share again.
 * Keep the daemon's typed package failures and cloud refusals intact.
 */
export function packageShareFailure(error: unknown, lostReply: string): never {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code?.startsWith('core.catalog.packageAnalysis.')
  )
    throw error;
  if (error.payload.kind === 'capability_unavailable')
    throw new ShareOperationError('unavailable', error.message, 'prepare');
  if (commitDetailRecord(error.payload.details)?.['writeSent'] === true)
    throw new ShareOperationError('connection', lostReply, 'commit');
  throw new ShareOperationError('connection', error.message, 'prepare');
}

/**
 * Translate a `core.catalog.packageAnalysis.commit` daemon operation error
 * into the legacy desktop share/cloud error class expected by
 * `toShareOperationResult`. Daemon outages (code-free `unavailable` or
 * `capability_unavailable`) remain `CanopyOperationError` so callers distinguish
 * them cleanly without falling back to Electron main.
 */
export function mapPackageAnalysisCommitDaemonError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const { code, message, details } = error.payload;
  if (!code?.startsWith('core.catalog.packageAnalysis.')) return error;
  const detail = commitDetailRecord(details);
  if (detail?.['writeSent'] === true) {
    noteCloudWriteSent();
  }
  const stage = commitStageOf(detail);
  const text = (key: string): string | undefined => {
    const value = detail?.[key];
    return typeof value === 'string' ? value : undefined;
  };
  const num = (key: string): number | undefined => {
    const value = detail?.[key];
    return typeof value === 'number' ? value : undefined;
  };
  switch (code) {
    case 'core.catalog.packageAnalysis.missing':
    case 'core.catalog.packageAnalysis.notFound':
    case 'core.catalog.packageAnalysis.blobNotFound':
      return new ShareStageError(stage, new PackageAnalysisMissingError());
    case 'core.catalog.packageAnalysis.blocked':
      return new ShareStageError(
        stage,
        new PackageAnalysisBlockedError(text('secretRefusal')),
      );
    case 'core.catalog.packageAnalysis.stale':
      return new ShareOperationError('dependency-review', message, stage);
    case 'core.catalog.packageAnalysis.cloudCopyMismatch':
      return new ShareOperationError('dependency-review', message, stage);
    case 'core.catalog.packageAnalysis.secretDetected':
      return new SkillSecretDetectedError(message, stage);
    case 'core.catalog.packageAnalysis.cloudCapabilityUnavailable': {
      const clientCode =
        text('clientCode') === 'cloud-not-configured'
          ? 'cloud-not-configured'
          : 'unsupported-capability';
      return new ShareStageError(
        stage,
        new CanopyCloudClientError(clientCode, message),
      );
    }
    case 'core.catalog.packageAnalysis.cloudAccountMismatch':
      return new ShareStageError(
        stage,
        new CanopyCloudClientError('missing-api-key', message),
      );
    case 'core.catalog.packageAnalysis.cloudUnauthenticated': {
      const httpStatus = num('httpStatus');
      if (httpStatus !== undefined) {
        return new ShareStageError(
          stage,
          new CanopyCloudClientError(
            'http-error',
            message,
            httpStatus,
            text('serverCode'),
            undefined,
            detail?.['validatedServerError'] === true,
            num('retryAfterMs'),
            false,
            num('requiredPackageVersion'),
            undefined,
            undefined,
            undefined,
            text('serverReason'),
            text('requestId'),
            text('serverOrganizationId'),
          ),
        );
      }
      return new ShareStageError(
        stage,
        new CanopyCloudClientError(
          text('clientCode') === 'cloud-not-configured'
            ? 'cloud-not-configured'
            : 'missing-api-key',
          message,
        ),
      );
    }
    case 'core.catalog.packageAnalysis.cloudUploadFailed': {
      if (detail?.['deadlineExceeded'] === true) {
        return new ShareOperationError('connection', message, stage);
      }
      const httpStatus = num('httpStatus');
      if (httpStatus !== undefined) {
        return new ShareStageError(
          stage,
          new CanopyCloudClientError(
            'http-error',
            message,
            httpStatus,
            text('serverCode'),
            undefined,
            detail?.['validatedServerError'] === true,
            num('retryAfterMs'),
            false,
            num('requiredPackageVersion'),
            undefined,
            undefined,
            undefined,
            text('serverReason'),
            text('requestId'),
            text('serverOrganizationId'),
          ),
        );
      }
      const clientCode =
        text('clientCode') === 'invalid-response'
          ? 'invalid-response'
          : 'network-error';
      return new ShareStageError(
        stage,
        new CanopyCloudClientError(clientCode, message),
      );
    }
    default:
      return error;
  }
}
