// ---------------------------------------------------------------------------
// Cloud project creation in the chat client: the command payload, the
// repository create request and its durable claim, and the explicit outcome
// (REG-3021).
//
// `portal.workspace.create` on the cloud leg takes the LOCAL
// `CloudWorkspaceCreateCommandPayload` below. The protocol's
// `RemoteControlWorkspaceCreatePayload` stays Remote Control's `remote-clone`
// contract and is not widened.
//
// A repository create is one durable request. Its idempotency key (the
// project's `externalId`) is claimed BEFORE the POST and kept with the
// canonical request it was minted for, so a retry after a lost response, a
// reload or a GitHub OAuth round-trip re-sends the same key, while changed
// input is a new request with a new key. The claim is released only when the
// project is set up (READY) or the user abandons it; every failure keeps it,
// so nothing ever POSTs a second repository behind the user's back.
//
// The outcome tells four cases apart, because each needs a different screen:
// `ready` (close), `pending` (the project exists, setup is running: Finishing
// setup), `failed-with-workspace` (the project exists: Settings, Retry setup)
// and `failed-before-workspace` (nothing was created: fix, retry, or choose
// another source). A 2xx alone is never READY: the repository's provisioning
// state decides.
//
// Browser-safe and pure.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// The command payload
// ---------------------------------------------------------------------------

/**
 * The cloud leg's `portal.workspace.create` payload. Every field but `name` is
 * optional and a Cowork create sends exactly what it sent before; the
 * `repository` key is present only when the user picked a repository source.
 */
export interface CloudWorkspaceCreateCommandPayload {
  readonly name: string;
  /** Background first-workspace provision only (Cowork). */
  readonly firstWorkspaceOnly?: true;
  readonly blueprintExternalId?: string;
  readonly blueprintContentHash?: string;
  readonly blueprintSeed?: 'curated' | 'shared';
  /** The organization the project is created in; absent for Personal. */
  readonly ownerOrganizationId?: string;
  /** The selected repository source (REG-3021); never sent for Cowork. */
  readonly repository?: CloudRepositorySourceInput;
}

export type CloudRepositoryCreateCommand =
  | {
      readonly ok: true;
      readonly name: string;
      /** Unvalidated: `prepareCloudRepositoryCreate` parses it strictly. */
      readonly repository: unknown;
      /** Unvalidated owner organization; absent or blank is Personal. */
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

/**
 * The repository create a command payload asks for, or `null` when it has no
 * `repository` key (a Cowork create, left exactly as before). The key's
 * presence decides, so `repository: null` is refused rather than becoming a
 * Cowork project, mirroring the route.
 *
 * Refused on the client, before any request: any Cowork-only field
 * (first-workspace provision, Blueprint seed). A blank owner is Personal, as
 * for Cowork.
 */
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

// ---------------------------------------------------------------------------
// The request and its claim
// ---------------------------------------------------------------------------

export interface PreparedCloudRepositoryCreate {
  /** The normalized request, carrying the claimed `externalId`. */
  readonly request: CloudRepositoryCreateRequest;
  /** What to persist before the POST. */
  readonly claim: RepositoryCreateClaim;
  /** True when a stored claim for this exact request was reused. */
  readonly reused: boolean;
}

export type CloudRepositoryCreatePreparation =
  | { readonly ok: true; readonly prepared: PreparedCloudRepositoryCreate }
  | {
      readonly ok: false;
      readonly code: CloudRepositoryCreateRequestRejection;
    };

/**
 * Validates a repository create with the route's own strict parser and binds
 * it to its idempotency key: the stored claim's `externalId` when its
 * canonical request is this one (a retry), otherwise a fresh one from
 * `mintExternalId` (new input is a new, intentional request).
 */
export function prepareCloudRepositoryCreate(
  command: {
    readonly name: string;
    readonly repository: unknown;
    /** Absent is Personal, as in the parser. */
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

/** The Add project source a repository request was made from. */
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

// ---------------------------------------------------------------------------
// The outcome
// ---------------------------------------------------------------------------

/** What the dialog offers after a failure. */
export type CloudWorkspaceCreateRecovery =
  /** Submit again: the same request id is re-sent, nothing is duplicated. */
  | 'retry'
  /**
   * GitHub may have created the repository: add it with the GitHub picker or
   * its URL instead, which is a new request. Never re-POSTs Create new.
   */
  | 'choose-source'
  /** This request id was used with other details: abandon it and start again. */
  | 'start-again'
  /** The project exists: open its settings, or Retry setup when offered. */
  | 'repository-setup'
  /** Change the input or fix access on GitHub, then submit. */
  | 'edit';

export interface CloudWorkspaceCreateFailure {
  /** The typed repository or GitHub connection code; null for anything else. */
  readonly code: CloudRepositoryFailureCode | null;
  /** Fixed copy to show; never text from a provider. */
  readonly message: string;
  /**
   * The same request may succeed later without any change (busy, rate limit,
   * outage, an unconfirmed transport failure). Never retried automatically.
   */
  readonly retryable: boolean;
  /** Seconds the server asked to wait (capped at 30), or null. */
  readonly retryAfterSeconds: number | null;
  /**
   * Allowlisted diagnostics: requestId, workspaceId, manifest commit/hash,
   * and the linked repository a multi-repo failure is about.
   */
  readonly details: CloudRepositoryErrorDetails | null;
  readonly recovery: CloudWorkspaceCreateRecovery;
}

export type CloudWorkspaceCreateOutcome =
  | {
      readonly kind: 'ready';
      /** Null only for a Cowork create whose answer carried no id. */
      readonly workspaceId: string | null;
      /** The repository, for a repository project; null for Cowork. */
      readonly repository: CloudWorkspaceRepositoryDto | null;
    }
  | {
      readonly kind: 'pending';
      readonly workspaceId: string;
      /** Null when the answer could not be read; poll it with GET repository. */
      readonly repository: CloudWorkspaceRepositoryDto | null;
      /** When to check again, from `Retry-After`. */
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

/**
 * Shown when a create did not answer at all (the network dropped, the tab
 * lost its connection). The request may have landed, so the claim is kept
 * and the same id is re-sent on retry.
 */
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

/** A failure for a typed code the client decided on itself (no request). */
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

/**
 * A failed Cowork create, which reports only its message. Its own claim
 * already makes submitting the same input again safe.
 */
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

/**
 * Reads what a failed create request threw. A typed repository or GitHub
 * code keeps its fixed copy, allowlisted details, `retryable` and
 * `Retry-After`; another Canopy error keeps its existing message (unknown
 * errors read as the generic copy, as before); a request that never answered
 * is unconfirmed and retryable with the same id.
 */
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
      // A multi-repo failure about a linked repository names it (REG-3023).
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
    // Not a repository answer (account still settling, an outage, the edge):
    // the request id is kept, so trying again is always safe.
    retryable: true,
    retryAfterSeconds: error.retryAfterSeconds,
    details: null,
    recovery: 'retry',
  };
}

/**
 * The outcome of a failed request: once the answer names the project it
 * created (`details.workspaceId`), recovery happens on that project and its
 * id is kept; it is never re-created under a fresh id. A
 * `cloud-repository-org-copy-exists` refusal names the member's existing
 * copy instead: nothing was created, and the id stays in `details` for a
 * host that opens that copy.
 */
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

/**
 * The outcome a create answer carries for the project it names: READY,
 * still PENDING (also when the repository could not be read), or a FAILED
 * setup on the existing project.
 */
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

/**
 * The stored failure of a project whose setup FAILED, or null for any other
 * state: its fixed copy, and whether Retry setup is offered
 * (`provisioning.retryable`, the server's answer for that stored code).
 */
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

/** The message an older caller that only shows an error string displays. */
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

// ---------------------------------------------------------------------------
// What the Add project dialog gets from its host for repository outcomes
// ---------------------------------------------------------------------------

/**
 * The settings tab a repository project's Repository details and Retry setup
 * live on (REG-3021 B6 registers it under this id).
 */
export const CLOUD_WORKSPACE_REPOSITORY_SETTINGS_TAB = 'repository';

/**
 * The host actions behind a repository outcome. `onCreate(name, blueprint?,
 * repository?)` itself returns the outcome; these act on what it named.
 */
export interface CloudRepositoryCreateHost {
  /**
   * A pending setup finished (the setup hook saw READY): the host lands on
   * the project. Call after closing the dialog.
   */
  readonly onSetupReady: (workspaceId: string) => void;
  /**
   * Opens the project's settings on its Repository tab, closing the Add
   * project dialog first. The pending claim is kept.
   */
  readonly openSettings: (workspaceId: string) => void;
  /** Explicit abandon (Start again): forgets the pending request and draft. */
  readonly abandon: () => void;
  /** The page's web core while it has one, for Retry setup (CAN-6110). */
  readonly webCore?: WebCoreConnection | null;
}

// ---------------------------------------------------------------------------
// Copy for the outcome states (B5 renders them; B6 reuses the setup ones)
// ---------------------------------------------------------------------------

export const CLOUD_REPOSITORY_SETUP_COPY = {
  /** Title while a repository project's setup is running. */
  pendingTitle: 'Finishing setup',
  pendingMessage: 'The project is added. Its setup is still running.',
  /** After the bounded wait: setup may be running, or may have stopped. */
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
