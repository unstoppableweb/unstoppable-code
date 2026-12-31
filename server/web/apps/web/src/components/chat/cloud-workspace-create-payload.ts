import {
  canonicalCloudRepositoryRequest,
  isCloudRepositoryCreateBody,
  isCloudRepositoryFailureCode,
  parseCloudRepositoryCreateRequest,
  readCloudRepositoryErrorDetails,
  type CloudRepositoryCreateRequest,
  type CloudRepositoryCreateRequestRejection,
  type CloudRepositoryErrorDetails,
  type CloudRepositoryFailureCode,
  type CloudRepositorySourceInput,
  type CloudWorkspaceRepositoryDto,
} from '@/lib/cloud/cloud-repository-contracts';
import {
  cloudRepositoryFailureCopy,
  isCloudRepositoryFailureRetryable,
} from '@/lib/cloud/cloud-repository-errors';
import { canonicalizeUuid } from '@/lib/uuid';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import type { AddProjectSource } from './add-project-param';
import type { RepositoryCreateClaim } from './cloud-repository-create-draft';
import { CloudRequestError } from './cloud-request-error';

export interface CloudWorkspaceCreateCommandPayload {
  readonly name: string;
  readonly firstWorkspaceOnly?: true;
  readonly blueprintExternalId?: string;
  readonly blueprintContentHash?: string;
  readonly blueprintSeed?: 'curated' | 'shared';
  readonly ownerOrganizationId?: string;
  readonly repository?: CloudRepositorySourceInput;
}

export type CloudRepositoryCreateCommand =
  | {
      readonly ok: true;
      readonly name: string;
      readonly repository: unknown;
      readonly ownerOrganizationId: unknown;
    }
  | {
      readonly ok: false;
      readonly code: CloudRepositoryCreateRequestRejection;
    };

const COWORK_ONLY_FIELDS = [
  'firstWorkspaceOnly',
  'blueprintExternalId',
  'blueprintContentHash',
  'blueprintSeed',
] as const;

export function readCloudRepositoryCreateCommand(
  payload: Readonly<Record<string, unknown>>,
): CloudRepositoryCreateCommand | null {
  if (!isCloudRepositoryCreateBody(payload)) return null;
  const owner = payload.ownerOrganizationId;
  if (COWORK_ONLY_FIELDS.some((field) => payload[field] !== undefined)) {
    return { ok: false, code: 'cloud-repository-request-invalid' };
  }
  return {
    ok: true,
    name: typeof payload.name === 'string' ? payload.name : '',
    repository: payload.repository,
    ownerOrganizationId: owner === undefined || owner === '' ? null : owner,
  };
}

export interface PreparedCloudRepositoryCreate {
  readonly request: CloudRepositoryCreateRequest;
  readonly claim: RepositoryCreateClaim;
  readonly reused: boolean;
}

export type CloudRepositoryCreatePreparation =
  | { readonly ok: true; readonly prepared: PreparedCloudRepositoryCreate }
  | {
      readonly ok: false;
      readonly code: CloudRepositoryCreateRequestRejection;
    };

export function prepareCloudRepositoryCreate(
  command: {
    readonly name: string;
    readonly repository: unknown;
    readonly ownerOrganizationId?: unknown;
  },
  stored: RepositoryCreateClaim | null,
  mintExternalId: () => string,
): CloudRepositoryCreatePreparation {
  const candidate = stored?.externalId ?? canonicalizeUuid(mintExternalId());
  const parsed = parseCloudRepositoryCreateRequest({
    externalId: candidate,
    name: command.name,
    repository: command.repository,
    ownerOrganizationId: command.ownerOrganizationId,
  });
  if (!parsed.ok) return { ok: false, code: parsed.code };
  const canonicalRequest = canonicalCloudRepositoryRequest(parsed.request);
  const reused =
    stored !== null && stored.canonicalRequest === canonicalRequest;
  const externalId =
    stored === null || reused
      ? parsed.request.externalId
      : canonicalizeUuid(mintExternalId());
  return {
    ok: true,
    prepared: {
      request: { ...parsed.request, externalId },
      claim: { externalId, canonicalRequest },
      reused,
    },
  };
}

export function addProjectSourceOf(
  repository: CloudRepositorySourceInput,
): AddProjectSource {
  switch (repository.source) {
    case 'github-picker':
      return 'github';
    case 'github-url':
      return 'url';
    case 'create-new':
      return 'create-new';
  }
}

export type CloudWorkspaceCreateRecovery =
  | 'retry'
  | 'choose-source'
  | 'start-again'
  | 'repository-setup'
  | 'edit';

export interface CloudWorkspaceCreateFailure {
  readonly code: CloudRepositoryFailureCode | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;
  readonly details: CloudRepositoryErrorDetails | null;
  readonly recovery: CloudWorkspaceCreateRecovery;
}

export type CloudWorkspaceCreateOutcome =
  | {
      readonly kind: 'ready';
      readonly workspaceId: string | null;
      readonly repository: CloudWorkspaceRepositoryDto | null;
    }
  | {
      readonly kind: 'pending';
      readonly workspaceId: string;
      readonly repository: CloudWorkspaceRepositoryDto | null;
      readonly retryAfterSeconds: number | null;
    }
  | {
      readonly kind: 'failed-with-workspace';
      readonly workspaceId: string;
      readonly failure: CloudWorkspaceCreateFailure;
    }
  | {
      readonly kind: 'failed-before-workspace';
      readonly failure: CloudWorkspaceCreateFailure;
    };

export const CLOUD_WORKSPACE_CREATE_UNCONFIRMED_MESSAGE =
  "Couldn't confirm the project was added. Try again to finish adding it.";

function recoveryFor(
  code: CloudRepositoryFailureCode | null,
): CloudWorkspaceCreateRecovery {
  if (code === null) return 'retry';
  if (code === 'cloud-repository-creation-uncertain') return 'choose-source';
  if (code === 'cloud-repository-idempotency-conflict') return 'start-again';
  return isCloudRepositoryFailureRetryable(code) ? 'retry' : 'edit';
}

export function cloudWorkspaceCreateRefusal(
  code: CloudRepositoryFailureCode,
): CloudWorkspaceCreateFailure {
  return {
    code,
    message: cloudRepositoryFailureCopy(code),
    retryable: isCloudRepositoryFailureRetryable(code),
    retryAfterSeconds: null,
    details: null,
    recovery: recoveryFor(code),
  };
}

export function cloudWorkspaceCreateMessageFailure(
  message: string,
): CloudWorkspaceCreateFailure {
  return {
    code: null,
    message,
    retryable: true,
    retryAfterSeconds: null,
    details: null,
    recovery: 'retry',
  };
}

export function cloudWorkspaceCreateFailureFromError(
  error: unknown,
): CloudWorkspaceCreateFailure {
  if (!(error instanceof CloudRequestError)) {
    return {
      code: null,
      message: CLOUD_WORKSPACE_CREATE_UNCONFIRMED_MESSAGE,
      retryable: true,
      retryAfterSeconds: null,
      details: null,
      recovery: 'retry',
    };
  }
  if (isCloudRepositoryFailureCode(error.code)) {
    const details = readCloudRepositoryErrorDetails(error.details);
    const copy = cloudRepositoryFailureCopy(error.code);
    return {
      code: error.code,
      message:
        details?.repositoryFullName === undefined
          ? copy
          : `${details.repositoryFullName}: ${copy}`,
      retryable: error.retryable,
      retryAfterSeconds: error.retryAfterSeconds,
      details,
      recovery: recoveryFor(error.code),
    };
  }
  return {
    code: null,
    message: error.message,
    retryable: true,
    retryAfterSeconds: error.retryAfterSeconds,
    details: null,
    recovery: 'retry',
  };
}

export function cloudWorkspaceCreateFailureOutcome(
  failure: CloudWorkspaceCreateFailure,
): CloudWorkspaceCreateOutcome {
  const workspaceId = failure.details?.workspaceId;
  return workspaceId === undefined ||
    failure.code === 'cloud-repository-org-copy-exists'
    ? { kind: 'failed-before-workspace', failure }
    : {
        kind: 'failed-with-workspace',
        workspaceId,
        failure: { ...failure, recovery: 'repository-setup' },
      };
}

export function cloudRepositoryCreateAnswerOutcome(
  workspaceId: string,
  repository: CloudWorkspaceRepositoryDto | null,
  retryAfterSeconds: number | null,
): CloudWorkspaceCreateOutcome {
  if (repository?.provisioning.state === 'READY') {
    return { kind: 'ready', workspaceId, repository };
  }
  const failure =
    repository === null
      ? null
      : cloudRepositorySetupFailure(workspaceId, repository);
  return failure === null
    ? { kind: 'pending', workspaceId, repository, retryAfterSeconds }
    : { kind: 'failed-with-workspace', workspaceId, failure };
}

export function cloudRepositorySetupFailure(
  workspaceId: string,
  repository: CloudWorkspaceRepositoryDto,
): CloudWorkspaceCreateFailure | null {
  const { provisioning } = repository;
  if (provisioning.state !== 'FAILED' || provisioning.errorCode === null) {
    return null;
  }
  return {
    code: provisioning.errorCode,
    message: cloudRepositoryFailureCopy(provisioning.errorCode),
    retryable: provisioning.retryable,
    retryAfterSeconds: null,
    details: { workspaceId },
    recovery: 'repository-setup',
  };
}

export function cloudWorkspaceCreateOutcomeMessage(
  outcome: CloudWorkspaceCreateOutcome,
): string | null {
  switch (outcome.kind) {
    case 'ready':
      return null;
    case 'pending':
      return CLOUD_REPOSITORY_SETUP_COPY.pendingMessage;
    case 'failed-with-workspace':
    case 'failed-before-workspace':
      return outcome.failure.message;
  }
}

export const CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB = 'repository';

export interface CloudRepositoryCreateHost {
  readonly onSetupReady: (workspaceId: string) => void;
  readonly openSettings: (workspaceId: string) => void;
  readonly abandon: () => void;
  readonly webCore?: WebCoreConnection | null;
}

export const CLOUD_REPOSITORY_SETUP_COPY = {
  pendingTitle: 'Finishing setup',
  pendingMessage: 'The project is added. Its setup is still running.',
  stalledMessage:
    'Setup is taking longer than usual. Check again, or retry setup.',
  readyMessage: 'The project is set up.',
  checkAgain: 'Check again',
  checking: 'Checking…',
  retrySetup: 'Try again',
  retrying: 'Trying again…',
  openSettings: 'Open project settings',
  startAgain: 'Start again',
} as const;
