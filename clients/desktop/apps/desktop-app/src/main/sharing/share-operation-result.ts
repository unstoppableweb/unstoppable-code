import { BRAND } from '@canopy/brand/current';
import {
  boundShareFailureMessage,
  type ShareFailure,
  type ShareFailureCommitState,
  type ShareFailureKind,
  type ShareFailureStage,
  type ShareOperationResult,
} from '@canopy/protocol/sharing';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { trackCloudWrites } from '../canopy-cloud/cloud-write-tracking';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { RESOURCE_REFUSAL } from '../lib/resource-context-error';

const CLOUD_DISPLAY_NAME = `${BRAND.displayName} Cloud`;

const GENERIC_MESSAGE: Record<ShareFailureKind, string> = {
  authentication: `Log in to ${CLOUD_DISPLAY_NAME} again to share.`,
  'organization-plan': 'This organization has no active plan.',
  permission: "You don't have permission to share with this audience.",
  conflict: 'This item changed on the server. Review it and try again.',
  'dependency-review':
    'The included files changed. Review them, then share again.',
  connection: `Couldn't reach ${CLOUD_DISPLAY_NAME}. Check your connection and try again.`,
  unavailable: 'Sharing is unavailable for this item.',
  unknown: "Couldn't share. Try again.",
};

export class ShareOperationError extends Error {
  constructor(
    readonly kind: ShareFailureKind,
    message: string,
    readonly stage?: ShareFailureStage,
  ) {
    super(message);
    this.name = 'ShareOperationError';
  }
}

export class SkillSecretDetectedError extends ShareOperationError {
  constructor(message: string, stage: ShareFailureStage) {
    super('unavailable', message, stage);
    this.name = 'SkillSecretDetectedError';
  }
}

export class PackageAnalysisBlockedError extends ShareOperationError {
  readonly secretDetected: boolean;
  constructor(secretRefusal?: string) {
    super(
      'dependency-review',
      secretRefusal ??
        'Dependencies are not ready to package. Resolve the listed problems first.',
      'prepare',
    );
    this.name = 'PackageAnalysisBlockedError';
    this.secretDetected = secretRefusal !== undefined;
  }
}

export class PackageAnalysisMissingError extends ShareOperationError {
  constructor() {
    super(
      'dependency-review',
      'Dependency analysis expired. Run the analysis again.',
      'prepare',
    );
    this.name = 'PackageAnalysisMissingError';
  }
}

export class ShareStageError extends Error {
  constructor(
    readonly stage: ShareFailureStage,
    readonly failureCause: unknown,
  ) {
    super(
      failureCause instanceof Error
        ? failureCause.message
        : 'Share step failed.',
    );
    this.name = 'ShareStageError';
  }
}

export async function withShareStage<T>(
  stage: ShareFailureStage,
  task: () => Promise<T>,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof ShareStageError) throw error;
    throw new ShareStageError(stage, error);
  }
}

function connectionFailureState(stage: ShareFailureStage): {
  commitState: ShareFailureCommitState;
  retryable: boolean;
} {
  if (stage === 'publish') return { commitState: 'unknown', retryable: false };
  if (stage === 'finish') return { commitState: 'committed', retryable: false };
  return { commitState: 'not-committed', retryable: true };
}

function isConnectionStatus(status: number | undefined): boolean {
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}

export interface ShareFailureContext {
  writeSent: boolean;
}

function cloudFailure(
  error: CanopyCloudClientError,
  requestedStage: ShareFailureStage,
  writeSent: boolean,
): ShareFailure {
  const stage =
    requestedStage === 'publish' && error.failedRead && !writeSent
      ? 'access'
      : requestedStage;
  const metadata = {
    ...(error.status !== undefined ? { httpStatus: error.status } : {}),
    ...(error.serverCode !== undefined ? { serverCode: error.serverCode } : {}),
    ...(error.requestId !== undefined ? { requestId: error.requestId } : {}),
    ...(error.retryAfterMs !== undefined
      ? { retryAfterMs: error.retryAfterMs }
      : {}),
  };
  const definite = (
    kind: ShareFailureKind,
    message: string,
    extra: Pick<ShareFailure, 'organizationId' | 'reason'> = {},
  ): ShareFailure => ({
    version: 1,
    kind,
    stage,
    message: boundShareFailureMessage(message),
    commitState: stage === 'finish' ? 'committed' : 'not-committed',
    retryable: false,
    ...metadata,
    ...extra,
  });
  const serverMessage = error.isValidatedServerError
    ? stripStatusPrefix(error.message)
    : undefined;

  if (error.code === 'cloud-not-configured' || error.code === 'missing-api-key')
    return definite('authentication', GENERIC_MESSAGE.authentication);
  if (error.code === 'unsupported-capability')
    return definite('unavailable', GENERIC_MESSAGE.unavailable);

  if (error.serverReason === 'publisher_role_required')
    return definite('permission', serverMessage ?? GENERIC_MESSAGE.permission, {
      reason: 'publisher_role_required',
    });

  if (error.isValidatedServerError && error.status !== undefined) {
    if (error.status === 401)
      return definite('authentication', GENERIC_MESSAGE.authentication);
    if (error.status === 403)
      return definite(
        'permission',
        serverMessage ?? GENERIC_MESSAGE.permission,
      );
    if (error.status === 409)
      return definite('conflict', serverMessage ?? GENERIC_MESSAGE.conflict);
    if (error.status === 404 || error.status === 426)
      return definite(
        'unavailable',
        serverMessage ?? GENERIC_MESSAGE.unavailable,
      );
    if (!isConnectionStatus(error.status))
      return definite('unknown', serverMessage ?? GENERIC_MESSAGE.unknown);
  }

  return {
    version: 1,
    kind: 'connection',
    stage,
    message: GENERIC_MESSAGE.connection,
    ...connectionFailureState(stage),
    ...metadata,
  };
}

function stripStatusPrefix(message: string): string {
  return message.replace(/^HTTP \d{3}: /, '');
}

export function shareFailureFromError(
  error: unknown,
  stage: ShareFailureStage,
  context: ShareFailureContext,
): ShareFailure {
  const { writeSent } = context;
  if (error instanceof ShareStageError)
    return shareFailureFromError(error.failureCause, error.stage, context);
  if (error instanceof CanopyCloudClientError)
    return cloudFailure(error, stage, writeSent);
  if (error instanceof ShareOperationError) {
    const failureStage = error.stage ?? stage;
    return {
      version: 1,
      kind: error.kind,
      stage: failureStage,
      message: boundShareFailureMessage(error.message),
      ...(error.kind === 'connection'
        ? connectionFailureState(failureStage)
        : {
            commitState:
              failureStage === 'finish' ? 'committed' : 'not-committed',
            retryable: false,
          }),
    };
  }
  if (
    !(stage === 'publish' && writeSent) &&
    error instanceof Error &&
    RESOURCE_REFUSAL.test(error.message.trim())
  ) {
    return {
      version: 1,
      kind: 'unavailable',
      stage,
      message: boundShareFailureMessage(error.message.trim()),
      commitState: 'not-committed',
      retryable: false,
    };
  }
  return {
    version: 1,
    kind: 'unknown',
    stage,
    message: GENERIC_MESSAGE.unknown,
    commitState:
      stage === 'publish' && writeSent
        ? 'unknown'
        : stage === 'finish'
          ? 'committed'
          : 'not-committed',
    retryable: false,
  };
}

export async function toShareOperationResult<T>(
  task: () => Promise<T>,
  stage: ShareFailureStage = 'publish',
): Promise<ShareOperationResult<T>> {
  const outcome = await runClassifiedShare(task, stage);
  return outcome.ok
    ? { ok: true, value: outcome.value }
    : { ok: false, failure: outcome.failure };
}

export async function runClassifiedShare<T>(
  task: () => Promise<T>,
  stage: ShareFailureStage = 'publish',
): Promise<
  { ok: true; value: T } | { ok: false; error: unknown; failure: ShareFailure }
> {
  const tracked = trackCloudWrites(task);
  try {
    return { ok: true, value: await tracked.result };
  } catch (error) {
    const writeSent = tracked.writeSent();
    const failure = shareFailureFromError(error, stage, { writeSent });
    logMainProcessWarn('[sharing] Share failed', {
      stage: failure.stage,
      kind: failure.kind,
      commitState: failure.commitState,
      writeSent,
      errorName: shareErrorName(error),
      ...(failure.httpStatus !== undefined
        ? { httpStatus: failure.httpStatus }
        : {}),
      ...(failure.serverCode !== undefined
        ? { serverCode: failure.serverCode }
        : {}),
      ...(failure.requestId !== undefined
        ? { requestId: failure.requestId }
        : {}),
    });
    return { ok: false, error, failure };
  }
}

function shareErrorName(error: unknown): string {
  const cause = error instanceof ShareStageError ? error.failureCause : error;
  return cause instanceof Error ? cause.name : typeof cause;
}
