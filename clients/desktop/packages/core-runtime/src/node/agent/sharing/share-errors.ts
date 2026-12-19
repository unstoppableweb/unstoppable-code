import {
  boundShareFailureMessage,
  type ShareFailure,
  type ShareFailureCommitState,
  type ShareFailureKind,
  type ShareFailureStage,
} from '@canopy/protocol/sharing';
import type {
  CoreAgentSharingErrorCode,
  CoreAgentSharingSerializedHostError,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';

const RESOURCE_REFUSAL =
  /\((?:context-mismatch|access-removed|unknown-provenance|cross-org-denied|org-destination-required)\)$/;

export class AgentSharingHostError extends Error {
  constructor(readonly detail: CoreAgentSharingSerializedHostError) {
    super(detail.message);
    this.name = 'AgentSharingHostError';
  }
}

export class AgentSharingStageError extends Error {
  constructor(
    readonly stage: ShareFailureStage,
    readonly failureCause: unknown,
  ) {
    super(
      failureCause instanceof Error
        ? failureCause.message
        : 'Share step failed.',
    );
    this.name = 'AgentSharingStageError';
  }
}

export class AgentSharingOperationError extends Error {
  constructor(
    readonly kind: ShareFailureKind,
    message: string,
    readonly stage?: ShareFailureStage,
  ) {
    super(message);
    this.name = 'AgentSharingOperationError';
  }
}

export async function withAgentShareStage<T>(
  stage: ShareFailureStage,
  task: () => Promise<T>,
): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof AgentSharingStageError) throw error;
    throw new AgentSharingStageError(stage, error);
  }
}

function genericMessages(
  cloudDisplayName: string,
): Readonly<Record<ShareFailureKind, string>> {
  return {
    authentication: `Log in to ${cloudDisplayName} again to share.`,
    'organization-plan': 'This organization has no active plan.',
    permission: "You don't have permission to share with this audience.",
    conflict: 'This item changed on the server. Review it and try again.',
    'dependency-review':
      'The included files changed. Review them, then share again.',
    connection: `Couldn't reach ${cloudDisplayName}. Check your connection and try again.`,
    unavailable: 'Sharing is unavailable for this item.',
    unknown: "Couldn't share. Try again.",
  };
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

function stripStatusPrefix(message: string): string {
  return message.replace(/^HTTP \d{3}: /, '');
}

function classifyCloudHostError(
  detail: CoreAgentSharingSerializedHostError,
  requestedStage: ShareFailureStage,
  writeSent: boolean,
  cloudDisplayName: string,
): ShareFailure {
  const generic = genericMessages(cloudDisplayName);
  const stage =
    requestedStage === 'publish' && detail.failedRead && !writeSent
      ? 'access'
      : requestedStage;
  const metadata = {
    ...(detail.status !== undefined ? { httpStatus: detail.status } : {}),
    ...(detail.serverCode !== undefined
      ? { serverCode: detail.serverCode }
      : {}),
    ...(detail.requestId !== undefined ? { requestId: detail.requestId } : {}),
    ...(detail.retryAfterMs !== undefined
      ? { retryAfterMs: detail.retryAfterMs }
      : {}),
  };
  const definite = (
    kind: ShareFailureKind,
    message: string,
    extra: Pick<ShareFailure, 'reason'> = {},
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
  const serverMessage = detail.isValidatedServerError
    ? stripStatusPrefix(detail.message)
    : undefined;

  if (
    detail.cloudCode === 'cloud-not-configured' ||
    detail.cloudCode === 'missing-api-key'
  ) {
    return definite('authentication', generic.authentication);
  }
  if (detail.cloudCode === 'unsupported-capability') {
    return definite('unavailable', generic.unavailable);
  }
  if (detail.serverReason === 'publisher_role_required') {
    return definite('permission', serverMessage ?? generic.permission, {
      reason: 'publisher_role_required',
    });
  }
  if (detail.isValidatedServerError && detail.status !== undefined) {
    if (detail.status === 401)
      return definite('authentication', generic.authentication);
    if (detail.status === 403)
      return definite('permission', serverMessage ?? generic.permission);
    if (detail.status === 409)
      return definite('conflict', serverMessage ?? generic.conflict);
    if (detail.status === 404 || detail.status === 426)
      return definite('unavailable', serverMessage ?? generic.unavailable);
    if (!isConnectionStatus(detail.status))
      return definite('unknown', serverMessage ?? generic.unknown);
  }
  return {
    version: 1,
    kind: 'connection',
    stage,
    message: generic.connection,
    ...connectionFailureState(stage),
    ...metadata,
  };
}

type HostOperationRefusal = Readonly<{
  operationKind: 'unavailable' | 'capability_unavailable';
  retry: 'never' | 'same_request';
}>;

/** A typed host refusal (`operation`, revision 3), when complete. */
function hostOperationRefusal(
  detail: CoreAgentSharingSerializedHostError,
): HostOperationRefusal | undefined {
  return detail.kind === 'operation' &&
    detail.operationKind !== undefined &&
    detail.retry !== undefined
    ? { operationKind: detail.operationKind, retry: detail.retry }
    : undefined;
}

// The seam's own fixed sentences (desktop `daemonUnavailableError` and
// `daemonNotOfferedError`), so a share failure never echoes host text.
const HOST_SERVICE_UNAVAILABLE_MESSAGE =
  "The app's background service is unavailable. Try again in a moment.";
const HOST_SERVICE_NOT_OFFERED_MESSAGE =
  'Restart the app to update its background service, then try again.';

/**
 * CAN-10577: the typed host refusal as this operation's error, with the same
 * kind and retry. A host step that sent no Cloud write claims `effects:
 * 'none'`, which IPC presentation requires (`OPERATION_CODE_PRESENTATIONS`);
 * one that did proves nothing, so it presents as unexpected.
 */
function hostOperationError(
  refusal: HostOperationRefusal,
  message: string,
  writeSent: boolean,
): CanopyOperationError {
  const notOffered = refusal.operationKind === 'capability_unavailable';
  return new CanopyOperationError({
    kind: refusal.operationKind,
    code: notOffered
      ? 'core.agentSharing.hostServiceNotOffered'
      : refusal.retry === 'same_request'
        ? 'core.agentSharing.hostServiceUnavailable'
        : 'core.agentSharing.hostServiceUnavailableNotRetried',
    message:
      message.trim().length > 0
        ? message
        : notOffered
          ? HOST_SERVICE_NOT_OFFERED_MESSAGE
          : HOST_SERVICE_UNAVAILABLE_MESSAGE,
    retry: { kind: refusal.retry },
    details: { effects: writeSent ? 'unknown' : 'none' },
  });
}

export function classifyAgentShareFailure(
  error: unknown,
  stage: ShareFailureStage,
  options: { readonly writeSent: boolean; readonly cloudDisplayName: string },
): ShareFailure {
  const generic = genericMessages(options.cloudDisplayName);
  if (error instanceof AgentSharingStageError) {
    return classifyAgentShareFailure(error.failureCause, error.stage, options);
  }
  if (error instanceof AgentSharingOperationError) {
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
  if (error instanceof AgentSharingHostError) {
    const writeSent = options.writeSent || error.detail.writeSent === true;
    if (error.detail.kind === 'cloud') {
      return classifyCloudHostError(
        error.detail,
        stage,
        writeSent,
        options.cloudDisplayName,
      );
    }
    if (error.detail.kind === 'share' && error.detail.shareKind) {
      const failureStage = error.detail.shareStage ?? stage;
      return {
        version: 1,
        kind: error.detail.shareKind,
        stage: failureStage,
        message: boundShareFailureMessage(error.detail.message),
        ...(error.detail.shareKind === 'connection'
          ? connectionFailureState(failureStage)
          : {
              commitState:
                failureStage === 'finish' ? 'committed' : 'not-committed',
              retryable: false,
            }),
      };
    }
    const refusal = hostOperationRefusal(error.detail);
    const refusalStage = error.detail.shareStage ?? stage;
    // A refusal after the publication write was sent proves nothing about
    // it: that stays the generic, uncertain failure below.
    if (refusal && !(refusalStage === 'publish' && writeSent)) {
      const notOffered = refusal.operationKind === 'capability_unavailable';
      const committed = refusalStage === 'finish';
      return {
        version: 1,
        kind: 'unavailable',
        stage: refusalStage,
        message: notOffered
          ? HOST_SERVICE_NOT_OFFERED_MESSAGE
          : HOST_SERVICE_UNAVAILABLE_MESSAGE,
        commitState: committed ? 'committed' : 'not-committed',
        retryable:
          !committed && !notOffered && refusal.retry === 'same_request',
      };
    }
    if (
      !(stage === 'publish' && writeSent) &&
      (error.detail.kind === 'resource_refusal' ||
        RESOURCE_REFUSAL.test(error.detail.message.trim()))
    ) {
      return {
        version: 1,
        kind: 'unavailable',
        stage,
        message: boundShareFailureMessage(error.detail.message.trim()),
        commitState: 'not-committed',
        retryable: false,
      };
    }
    return {
      version: 1,
      kind: 'unknown',
      stage,
      message: generic.unknown,
      commitState:
        stage === 'publish' && writeSent
          ? 'unknown'
          : stage === 'finish'
            ? 'committed'
            : 'not-committed',
      retryable: false,
    };
  }
  if (
    !(stage === 'publish' && options.writeSent) &&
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
    message: generic.unknown,
    commitState:
      stage === 'publish' && options.writeSent
        ? 'unknown'
        : stage === 'finish'
          ? 'committed'
          : 'not-committed',
    retryable: false,
  };
}

const AGENT_SHARING_ERROR_CODES: ReadonlySet<string> =
  new Set<CoreAgentSharingErrorCode>([
    'core.agentSharing.notFound',
    'core.agentSharing.invalidRequest',
    'core.agentSharing.conflict',
    'core.agentSharing.unauthorized',
    'core.agentSharing.hostUnavailable',
    'core.agentSharing.unavailable',
    'core.agentSharing.hostServiceUnavailable',
    'core.agentSharing.hostServiceUnavailableNotRetried',
    'core.agentSharing.hostServiceNotOffered',
  ]);

/**
 * The shared `AgentDefinitionsStore` throws `core.agentDefinitions.*` codes,
 * which `core.agentSharing.*` error schemas reject (the dispatcher would then
 * replace the error with a generic internal one). Map them onto the sharing
 * code with the same meaning, keeping the kind, message and retry directive.
 */
function sharingCodeFor(
  code: string,
  fallbackCode: CoreAgentSharingErrorCode,
): CoreAgentSharingErrorCode {
  switch (code) {
    case 'core.agentDefinitions.notFound':
      return 'core.agentSharing.notFound';
    case 'core.agentDefinitions.conflict':
    case 'core.agentDefinitions.duplicateName':
      return 'core.agentSharing.conflict';
    case 'core.agentDefinitions.invalidDefinition':
      return 'core.agentSharing.invalidRequest';
    default:
      return fallbackCode;
  }
}

function withAgentSharingCode(
  error: CanopyOperationError,
  fallbackCode: CoreAgentSharingErrorCode,
): CanopyOperationError {
  const { code } = error.payload;
  if (code === undefined || AGENT_SHARING_ERROR_CODES.has(code)) return error;
  return new CanopyOperationError(
    {
      kind: error.payload.kind,
      code: sharingCodeFor(code, fallbackCode),
      message: error.payload.message,
      retry: error.payload.retry,
    },
    error.runtimeCause ?? error,
  );
}

export function toAgentSharingOperationError(
  error: unknown,
  fallbackCode: CoreAgentSharingErrorCode = 'core.agentSharing.unavailable',
): CanopyOperationError {
  if (error instanceof CanopyOperationError) {
    return withAgentSharingCode(error, fallbackCode);
  }
  if (error instanceof AgentSharingHostError) {
    const { detail } = error;
    const refusal = hostOperationRefusal(detail);
    if (refusal)
      return hostOperationError(
        refusal,
        detail.message,
        detail.writeSent === true,
      );
    if (
      detail.cloudCode === 'missing-api-key' ||
      detail.cloudCode === 'cloud-not-configured' ||
      detail.status === 401
    ) {
      return new CanopyOperationError({
        kind: 'unauthenticated',
        code: 'core.agentSharing.unauthorized',
        message: detail.message,
        retry: { kind: 'never' },
      });
    }
    if (detail.status === 403) {
      return new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.agentSharing.unauthorized',
        message: detail.message,
        retry: { kind: 'never' },
      });
    }
    if (detail.status === 404) {
      return new CanopyOperationError({
        kind: 'not_found',
        code: 'core.agentSharing.notFound',
        message: detail.message,
        retry: { kind: 'never' },
      });
    }
    if (detail.status === 409) {
      return new CanopyOperationError({
        kind: 'conflict',
        code: 'core.agentSharing.conflict',
        message: detail.message,
        retry: { kind: 'never' },
      });
    }
    if (detail.cloudCode === 'unsupported-capability') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.agentSharing.unavailable',
        message: detail.message,
        retry: { kind: 'never' },
      });
    }
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: fallbackCode,
      message: detail.message,
      retry: { kind: 'never' },
    });
  }
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : 'Agent sharing operation failed.';
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: fallbackCode,
    message,
    retry: { kind: 'never' },
  });
}
