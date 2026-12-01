// ---------------------------------------------------------------------------
// Repository-backed cloud project creation: durable claim and fenced store
// (REG-3021). Server-only.
//
// A creation attempt is claimed, keyed by the client's idempotency key,
// before any GitHub POST, and is never expired or deleted by this module: its
// fingerprint and receipts outlive retry, archive and purge, so an old key can
// never recreate a deleted project.
//
// One lease fences every phase of an attempt: a random token with a 60 s
// expiry, bound to the GitHub connection `generation` (REG-3020's operation
// fence) that was current when it was acquired. Every publication runs in one
// short transaction that row-locks, in this order,
//   1. the user's GitHub connection (FOR SHARE): consent ACTIVE, the
//      attempt's GitHub account, and the bound generation;
//   2. the attempt (FOR UPDATE): matching token, unexpired lease, not a
//      terminal phase;
//   3. the linked workspace (FOR UPDATE, the lifecycle lock): neither
//      archived nor purged, and not removed,
// and only then writes. A concurrent Disconnect, reauthorization, sync,
// takeover, archive or purge either commits first (the checks then refuse) or
// waits for this short transaction. Every refusal is a typed
// `CloudRepositoryFenceRefusal`, never a generic throw. No transaction here
// spans network I/O; callers renew between bounded provider calls, and a
// timed-out holder must reacquire before progressing.
//
// Lease maintenance (acquire/renew/release) and the narrow late-receipt path
// are separate from publishing readiness. A stale holder, or one whose GitHub
// authorization changed, can never publish READY or FAILED, overwrite an id,
// or clear a newer holder's lease. Only the lease that dispatched Create new
// may undo that dispatch; anyone else must treat it as CREATE_UNCERTAIN.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { isCanopyJsonId } from '@canopy/protocol/canopy-json';
import { prisma, type RootPrismaClient } from '@/lib/prisma';
import { canonicalizeUuid, isCanonicalUuid, isUuid } from '@/lib/uuid';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import {
  isGitHubOwnerLogin,
  isGitHubRepositoryName,
} from '@/lib/github/repository-url';
import type { Prisma } from '../../../generated/client';
import { lockCloudWorkspace } from './cloud-lifecycle-service';
import {
  CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH,
  CLOUD_MANIFEST_MAX_CHILD_REPOS,
  parseCloudManifestSnapshot,
} from './cloud-manifest';
import {
  CLOUD_WORKSPACE_ROOT_SUBDIRECTORY,
  canonicalCloudRepositoryRequest,
  cloudChildRepositorySubdirectory,
  isCloudRepositoryFailureCode,
  parseCloudRepositoryCreateRequest,
  type CloudRepositoryCreateRequest,
  type CloudRepositoryFailureCode,
  type CloudRepositorySourceInput,
  type CloudWorkspaceExecutionKind,
  type GitHubRepositoryVisibility,
  type RepositoryProvisioningState,
} from './cloud-repository-contracts';
import { fingerprintCloudRepositoryRequest } from './cloud-repository-fingerprint';

/** Lifetime of a creation lease; renew between bounded provider calls. */
export const CLOUD_REPOSITORY_CREATION_LEASE_MS = 60_000;

/** The host every REG-3021 repository lives on. */
const GITHUB_HOST = 'github.com';
/** The template revision READY publishes. */
const READY_TEMPLATE_REVISION = 1;
const DEFAULT_BRANCH_MAX_LENGTH = 255;
const UNKNOWN_STORED_FAILURE: CloudRepositoryFailureCode =
  'cloud-repository-provisioning-failed';

export const CLOUD_REPOSITORY_CREATION_PHASES = [
  'ADMITTED',
  'CREATE_DISPATCHED',
  'IDENTITY_RESOLVED',
  'WORKSPACE_CREATED',
  'COMPLETE',
  'CREATE_UNCERTAIN',
] as const;
export type CloudRepositoryCreationPhase =
  (typeof CLOUD_REPOSITORY_CREATION_PHASES)[number];

/**
 * Why a fenced operation wrote nothing. Suggested mapping for callers:
 * - `github-disconnected` / `github-needs-reauth`: the matching
 *   `GitHubCloudConnectionError` (Reconnect);
 * - `github-identity-changed`: the signed-in GitHub identity is not the one
 *   the request was admitted for (identity-changed / reconnect);
 * - `authorization-superseded`: the connection generation moved (sync,
 *   reconnect); reverify with `requireGitHubCloudAccess`, release, reacquire;
 * - `attempt-not-found`: no attempt with this key for this user (foreign keys
 *   look exactly the same);
 * - `attempt-complete`: already READY, replay instead;
 * - `attempt-uncertain`: CREATE_UNCERTAIN, needs the user's explicit import;
 * - `lease-superseded`: another holder took over or the lease was released;
 *   stop without side effects;
 * - `lease-expired`: this holder timed out; reacquire before progressing;
 * - `workspace-archived` / `workspace-purged`: stop; never resurrect;
 * - `invalid-transition`: a phase or id invariant would break (a lost race
 *   or a caller bug); nothing was written.
 */
export const CLOUD_REPOSITORY_FENCE_REFUSALS = [
  'github-disconnected',
  'github-needs-reauth',
  'github-identity-changed',
  'authorization-superseded',
  'attempt-not-found',
  'attempt-complete',
  'attempt-uncertain',
  'lease-superseded',
  'lease-expired',
  'workspace-archived',
  'workspace-purged',
  'invalid-transition',
] as const;
export type CloudRepositoryFenceRefusal =
  (typeof CLOUD_REPOSITORY_FENCE_REFUSALS)[number];

/**
 * The repository identity frozen at IDENTITY_RESOLVED. Retries resume from it
 * and must not silently follow a rename, transfer or changed source.
 */
export interface CloudRepositoryResolvedIdentity {
  /** GitHub's immutable repository id (canonical decimal string). */
  readonly providerRepoId: string;
  /** GitHub's immutable owner account id. */
  readonly ownerId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly defaultBranch: string;
  /** The App installation that covered the repository when resolved. */
  readonly installationId: string;
  /** The Core project source adopted for that installation. */
  readonly coreProjectSourceId: string;
  /**
   * The canopy.json children of a multi-repo project (REG-3023), frozen with
   * the root, in manifest order (never empty when present). Absent for a
   * single-repository project. Every root check reads the root fields only.
   */
  readonly children?: readonly CloudRepositoryChildIdentity[];
}

/** A canopy.json child as frozen: its own identity and its manifest id. */
export type CloudRepositoryChildIdentity = Omit<
  CloudRepositoryResolvedIdentity,
  'children'
> & {
  /** The canopy.json `repos[].id`; mounted at `workspace/repos/<id>`. */
  readonly manifestRepoId: string;
};

export type CloudRepositoryWorkspaceLifecycle =
  | 'active'
  | 'archived'
  | 'purged';

export interface CloudRepositoryAttemptWorkspace {
  readonly externalId: string;
  readonly lifecycle: CloudRepositoryWorkspaceLifecycle;
  readonly provisioningState: RepositoryProvisioningState | null;
}

/** What the attempt's owner may see; never another user's data. */
export interface CloudRepositoryCreationAttemptRecord {
  readonly externalId: string;
  /** The normalized request, re-validated (fail closed) on every read. */
  readonly request: CloudRepositoryCreateRequest;
  readonly requestFingerprint: string;
  readonly githubAccountId: string;
  readonly phase: CloudRepositoryCreationPhase;
  readonly providerRepoId: string | null;
  readonly resolvedIdentity: CloudRepositoryResolvedIdentity | null;
  /** Unknown stored codes read as `cloud-repository-provisioning-failed`. */
  readonly errorCode: CloudRepositoryFailureCode | null;
  readonly workspace: CloudRepositoryAttemptWorkspace | null;
  /**
   * The attempt created a workspace whose row no longer exists. Like a purged
   * workspace, it must never be recreated under this key.
   */
  readonly workspaceRemoved: boolean;
  /** When the current holder's lease lapses; null when no lease is live. */
  readonly leaseExpiresAt: Date | null;
}

export type CloudRepositoryClaimResult =
  | {
      readonly kind: 'inserted';
      readonly attempt: CloudRepositoryCreationAttemptRecord;
    }
  | {
      readonly kind: 'existing';
      readonly attempt: CloudRepositoryCreationAttemptRecord;
    }
  /**
   * The key exists with another fingerprint or GitHub identity, or belongs
   * to another user. Deliberately identical in both cases: no metadata.
   */
  | { readonly kind: 'idempotency-conflict' };

/** Proof of holding an attempt's lease. Pass it back unchanged. */
export interface CloudRepositoryCreationLease {
  readonly userId: number;
  readonly externalId: string;
  readonly githubAccountId: string;
  /** The GitHub connection generation this lease is bound to. */
  readonly authorizationGeneration: number;
  readonly token: string;
  readonly expiresAt: Date;
}

export type CloudRepositoryLeaseAcquisition =
  | { readonly kind: 'acquired'; readonly lease: CloudRepositoryCreationLease }
  /** Another holder's unexpired lease; retry after `leaseExpiresAt`. */
  | { readonly kind: 'busy'; readonly leaseExpiresAt: Date }
  | { readonly kind: 'refused'; readonly refusal: CloudRepositoryFenceRefusal };

export type CloudRepositoryFencedResult<T> =
  | { readonly kind: 'written'; readonly value: T }
  | { readonly kind: 'refused'; readonly refusal: CloudRepositoryFenceRefusal };

/** The attempt as locked by the fence. */
export interface CloudRepositoryFencedAttempt {
  readonly id: number;
  readonly userId: number;
  readonly externalId: string;
  readonly request: CloudRepositoryCreateRequest;
  readonly githubAccountId: string;
  readonly phase: CloudRepositoryCreationPhase;
  readonly providerRepoId: string | null;
  readonly resolvedIdentity: CloudRepositoryResolvedIdentity | null;
  readonly cloudWorkspaceId: number | null;
  /**
   * This lease persisted CREATE_DISPATCHED (and so saw the POST's outcome).
   * False for a takeover, or for the dispatcher after it had to reacquire.
   */
  readonly dispatchedByThisLease: boolean;
}

/** The linked workspace as locked by the fence (active by construction). */
export interface CloudRepositoryFencedWorkspace {
  readonly id: number;
  readonly externalId: string;
  readonly accountId: number;
  readonly ownerOrganizationId: number | null;
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
  readonly coreSandboxTemplateId: string | null;
  readonly sandboxTemplateRevision: number;
}

export interface CloudRepositoryFencedState {
  /** The store clock, read once when the fence was checked. */
  readonly now: Date;
  readonly lease: CloudRepositoryCreationLease;
  readonly attempt: CloudRepositoryFencedAttempt;
  /** Null before WORKSPACE_CREATED. */
  readonly workspace: CloudRepositoryFencedWorkspace | null;
}

/**
 * Thrown inside a fenced write to roll the transaction back and report a
 * typed refusal instead of an error.
 */
export class CloudRepositoryFenceAbort extends Error {
  readonly refusal: CloudRepositoryFenceRefusal;

  constructor(refusal: CloudRepositoryFenceRefusal) {
    super(`Cloud repository fence refused: ${refusal}`);
    this.name = 'CloudRepositoryFenceAbort';
    this.refusal = refusal;
  }
}

/**
 * Phase progress that only touches the attempt:
 * - CREATE_DISPATCHED: Create new, persisted before the single POST; binds
 *   the dispatch to this lease's token;
 * - ADMITTED: back from CREATE_DISPATCHED only by the lease that dispatched,
 *   when its POST was refused before sending or definitively rejected (no
 *   repository exists) and no receipt was recorded;
 * - IDENTITY_RESOLVED: freezes the identity (an existing source from
 *   ADMITTED, Create new from CREATE_DISPATCHED with the receipt's id);
 * - CREATE_UNCERTAIN: a dispatch with no receipt; terminal, frees the lease.
 */
export type CloudRepositoryCreationProgress =
  | { readonly phase: 'CREATE_DISPATCHED' }
  | { readonly phase: 'ADMITTED' }
  | {
      readonly phase: 'IDENTITY_RESOLVED';
      readonly identity: CloudRepositoryResolvedIdentity;
    }
  | { readonly phase: 'CREATE_UNCERTAIN' };

/** GitHub display metadata read with the identity, for the repository row. */
export interface CloudWorkspaceRepositoryMetadata {
  readonly visibility: GitHubRepositoryVisibility | null;
  readonly description: string | null;
  readonly providerUpdatedAt: Date | null;
  readonly verifiedAt: Date;
}

/** Core ids to persist under the lease; each is set once, never replaced. */
export interface CloudRepositoryCoreResources {
  readonly coreSandboxTemplateId?: string;
  /** Per repository row, by ordinal (0 is the root); each must exist. */
  readonly repositories: readonly CloudRepositoryRowCoreResources[];
}

export interface CloudRepositoryRowCoreResources {
  readonly ordinal: number;
  readonly coreProjectId?: string;
  readonly coreMountId?: string;
}

/**
 * - recorded: the id is now the attempt's receipt;
 * - already-recorded: the same id was already recorded (idempotent);
 * - refused: not CREATE_DISPATCHED, another receipt, or not this user's.
 */
export type CloudRepositoryReceiptResult =
  | 'recorded'
  | 'already-recorded'
  | 'refused';

export interface CloudRepositoryStore {
  /**
   * Inserts the attempt or returns the owner's matching one. `request` must
   * be `parseCloudRepositoryCreateRequest` output; `githubAccountId` is the
   * identity `requireGitHubCloudAccess` verified.
   */
  claimCreationAttempt(input: {
    readonly userId: number;
    readonly request: CloudRepositoryCreateRequest;
    readonly githubAccountId: string;
  }): Promise<CloudRepositoryClaimResult>;
  /** The attempt behind one of the user's workspaces (retry/read paths). */
  readCreationAttemptByWorkspace(
    userId: number,
    workspaceExternalId: string,
  ): Promise<CloudRepositoryCreationAttemptRecord | null>;
  /**
   * Binds a new lease to the caller's freshly verified authorization
   * (`requireGitHubCloudAccess`'s `githubAccountId` and `generation`), which
   * must be current and the attempt's own GitHub identity.
   */
  acquireCreationLease(input: {
    readonly userId: number;
    readonly externalId: string;
    readonly githubAccountId: string;
    readonly generation: number;
  }): Promise<CloudRepositoryLeaseAcquisition>;
  /** Full fence check, then extends the lease from now. Call before each external mutation. */
  renewCreationLease(
    lease: CloudRepositoryCreationLease,
  ): Promise<CloudRepositoryFencedResult<CloudRepositoryCreationLease>>;
  /**
   * Lease maintenance under the token and expiry only, so a holder refused
   * for authorization or lifecycle can always step aside. With `errorCode`
   * (a known failure code) it also notes on the attempt why the holder
   * stopped; it never changes the phase or the workspace's provisioning
   * state.
   */
  releaseCreationLease(
    lease: CloudRepositoryCreationLease,
    errorCode?: CloudRepositoryFailureCode,
  ): Promise<CloudRepositoryFencedResult<null>>;
  persistCreationProgress(
    lease: CloudRepositoryCreationLease,
    progress: CloudRepositoryCreationProgress,
  ): Promise<CloudRepositoryFencedResult<CloudRepositoryCreationPhase>>;
  /**
   * Late receipt: records GitHub's repository id for a CREATE_DISPATCHED
   * attempt of this lease's user and identity, even after the lease lapsed or
   * was taken over. Sets the id only while none is stored, never advances the
   * phase and never replaces a different receipt.
   */
  recordCreationReceipt(
    lease: CloudRepositoryCreationLease,
    providerRepoId: string,
  ): Promise<CloudRepositoryReceiptResult>;
  /**
   * Persists the Core template id and per-row project/mount ids under the
   * full fence. An ordinal with no row for the workspace is
   * `invalid-transition`, and nothing is written.
   */
  recordRepositoryCoreResources(
    lease: CloudRepositoryCreationLease,
    resources: CloudRepositoryCoreResources,
  ): Promise<CloudRepositoryFencedResult<null>>;
  /**
   * Publishes READY (template revision 1), completes the attempt and frees
   * the lease. Requires the template, every repository's project and mount,
   * and a valid manifest snapshot.
   */
  settleCreationAttempt(
    lease: CloudRepositoryCreationLease,
  ): Promise<CloudRepositoryFencedResult<null>>;
  /**
   * Publishes a failure under the full fence: a known failure code on the
   * attempt and (when linked, and not READY) FAILED on the workspace, then
   * frees the lease. A holder whose authorization or lease is gone is
   * refused; it can still `releaseCreationLease(lease, errorCode)`.
   */
  failCreationAttempt(
    lease: CloudRepositoryCreationLease,
    errorCode: CloudRepositoryFailureCode,
  ): Promise<CloudRepositoryFencedResult<null>>;
  /**
   * The publication primitive: checks the full fence under row locks, then
   * runs `write` in the same transaction. `write` must not perform network
   * I/O or write the GitHub connection; throwing `CloudRepositoryFenceAbort`
   * rolls back and returns its refusal; any other throw rolls back and
   * propagates.
   */
  runFencedAttemptWrite<T>(
    lease: CloudRepositoryCreationLease,
    write: (
      tx: Prisma.TransactionClient,
      state: CloudRepositoryFencedState,
    ) => Promise<T>,
  ): Promise<CloudRepositoryFencedResult<T>>;
}

export interface CloudRepositoryStoreOptions {
  /** Another database client (integration tests); defaults to the facade. */
  readonly db?: RootPrismaClient;
  /** Lease clock; defaults to wall time. */
  readonly now?: () => Date;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

function assertUserId(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new RangeError('userId must be a positive integer');
  }
}

function assertExternalId(externalId: string): void {
  if (!isCanonicalUuid(externalId)) {
    throw new RangeError('externalId must be a canonical lower-case UUID');
  }
}

function assertGitHubId(value: string, name: string): void {
  if (!isCanonicalGitHubId(value)) {
    throw new RangeError(`${name} must be a canonical GitHub id`);
  }
}

function assertGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new RangeError('generation must be a non-negative integer');
  }
}

function assertLease(lease: CloudRepositoryCreationLease): void {
  assertUserId(lease.userId);
  assertExternalId(lease.externalId);
  assertGitHubId(lease.githubAccountId, 'githubAccountId');
  assertGeneration(lease.authorizationGeneration);
  if (!isCanonicalUuid(lease.token)) {
    throw new RangeError('lease token must be a canonical UUID');
  }
}

/** Whitespace or a control character never occurs in a valid ref name. */
function hasSpaceOrControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      /\s/.test(value[index])
    ) {
      return true;
    }
  }
  return false;
}

function isDefaultBranch(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= DEFAULT_BRANCH_MAX_LENGTH &&
    !value.startsWith('-') &&
    !hasSpaceOrControl(value)
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type IdentityFields = Omit<CloudRepositoryResolvedIdentity, 'children'>;

function readIdentityFields(
  value: Readonly<Record<string, unknown>>,
): IdentityFields | null {
  const {
    providerRepoId,
    ownerId,
    ownerLogin,
    repoName,
    defaultBranch,
    installationId,
    coreProjectSourceId,
  } = value;
  if (
    !isCanonicalGitHubId(providerRepoId) ||
    !isCanonicalGitHubId(ownerId) ||
    !isCanonicalGitHubId(installationId) ||
    typeof ownerLogin !== 'string' ||
    !isGitHubOwnerLogin(ownerLogin) ||
    typeof repoName !== 'string' ||
    !isGitHubRepositoryName(repoName) ||
    typeof defaultBranch !== 'string' ||
    !isDefaultBranch(defaultBranch) ||
    typeof coreProjectSourceId !== 'string' ||
    !isCanonicalUuid(coreProjectSourceId)
  ) {
    return null;
  }
  return {
    providerRepoId,
    ownerId,
    ownerLogin,
    repoName,
    defaultBranch,
    installationId,
    coreProjectSourceId,
  };
}

/**
 * Stored children: 1 to 15, unique manifest ids of at most 100 characters,
 * every repository distinct from the root and each other, and never children
 * of their own.
 */
function readChildren(
  value: unknown,
  rootRepoId: string,
): CloudRepositoryChildIdentity[] | null {
  if (!Array.isArray(value)) return null;
  const entries: readonly unknown[] = value;
  if (entries.length === 0 || entries.length > CLOUD_MANIFEST_MAX_CHILD_REPOS) {
    return null;
  }
  const ids = new Set<string>();
  const repoIds = new Set([rootRepoId]);
  const children: CloudRepositoryChildIdentity[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry.children !== undefined) return null;
    const fields = readIdentityFields(entry);
    const { manifestRepoId } = entry;
    if (
      fields === null ||
      !isCanopyJsonId(manifestRepoId) ||
      manifestRepoId.length > CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH ||
      ids.has(manifestRepoId) ||
      repoIds.has(fields.providerRepoId)
    ) {
      return null;
    }
    ids.add(manifestRepoId);
    repoIds.add(fields.providerRepoId);
    children.push({ ...fields, manifestRepoId });
  }
  return children;
}

/** JSON without `children` (every single-repository identity) has none. */
function readIdentity(value: unknown): CloudRepositoryResolvedIdentity | null {
  if (!isRecord(value)) return null;
  const root = readIdentityFields(value);
  if (root === null || value.children === undefined) return root;
  const children = readChildren(value.children, root.providerRepoId);
  return children === null ? null : { ...root, children };
}

function assertIdentity(identity: CloudRepositoryResolvedIdentity): void {
  if (readIdentity(identity) === null) {
    throw new RangeError('resolved repository identity is invalid');
  }
}

function assertFailureCode(errorCode: string): void {
  if (!isCloudRepositoryFailureCode(errorCode)) {
    throw new RangeError('errorCode must be a known failure code');
  }
}

function coreId(value: string | undefined, name: string): string | null {
  if (value === undefined) return null;
  if (!isUuid(value)) throw new RangeError(`${name} must be a UUID`);
  return canonicalizeUuid(value);
}

// ---------------------------------------------------------------------------
// Stored JSON
// ---------------------------------------------------------------------------

function sourceJson(
  source: CloudRepositorySourceInput,
): Prisma.InputJsonObject {
  switch (source.source) {
    case 'github-picker':
      return {
        source: source.source,
        installationId: source.installationId,
        providerRepoId: source.providerRepoId,
      };
    case 'github-url':
      return { source: source.source, url: source.url };
    case 'create-new':
      return {
        source: source.source,
        installationId: source.installationId,
        name: source.name,
        private: source.private,
        ...(source.description === undefined
          ? {}
          : { description: source.description }),
      };
  }
}

function requestJson(
  request: CloudRepositoryCreateRequest,
): Prisma.InputJsonObject {
  return {
    externalId: request.externalId,
    name: request.name,
    repository: sourceJson(request.repository),
    ownerOrganizationId: request.ownerOrganizationId,
  };
}

function identityFieldsJson(identity: IdentityFields): Prisma.InputJsonObject {
  return {
    providerRepoId: identity.providerRepoId,
    ownerId: identity.ownerId,
    ownerLogin: identity.ownerLogin,
    repoName: identity.repoName,
    defaultBranch: identity.defaultBranch,
    installationId: identity.installationId,
    coreProjectSourceId: identity.coreProjectSourceId,
  };
}

/** A single-repository identity is stored exactly as before REG-3023. */
function identityJson(
  identity: CloudRepositoryResolvedIdentity,
): Prisma.InputJsonObject {
  return {
    ...identityFieldsJson(identity),
    ...(identity.children === undefined
      ? {}
      : {
          children: identity.children.map((child) => ({
            ...identityFieldsJson(child),
            manifestRepoId: child.manifestRepoId,
          })),
        }),
  };
}

/** Only exact parser output is stored, so every stored request re-reads. */
function requireNormalizedRequest(
  request: CloudRepositoryCreateRequest,
): CloudRepositoryCreateRequest {
  const parsed = parseCloudRepositoryCreateRequest(requestJson(request));
  if (
    !parsed.ok ||
    parsed.request.externalId !== request.externalId ||
    canonicalCloudRepositoryRequest(parsed.request) !==
      canonicalCloudRepositoryRequest(request)
  ) {
    throw new RangeError(
      'request must be parseCloudRepositoryCreateRequest output',
    );
  }
  return parsed.request;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const ATTEMPT_FIELDS = {
  id: true,
  externalId: true,
  userId: true,
  requestFingerprint: true,
  validatedRequest: true,
  githubAccountId: true,
  phase: true,
  providerRepoId: true,
  resolvedIdentity: true,
  cloudWorkspaceId: true,
  errorCode: true,
  leaseToken: true,
  leaseExpiresAt: true,
  authorizationGeneration: true,
  dispatchLeaseToken: true,
} as const;

type AttemptRow = Prisma.CloudRepositoryCreationAttemptGetPayload<{
  select: typeof ATTEMPT_FIELDS;
}>;

const WORKSPACE_FIELDS = {
  id: true,
  externalId: true,
  accountId: true,
  ownerOrganizationId: true,
  executionKind: true,
  repositoryProvisioningState: true,
  coreSandboxTemplateId: true,
  sandboxTemplateRevision: true,
  archivedAt: true,
  purgedAt: true,
} as const;

type WorkspaceRow = Prisma.CloudWorkspaceGetPayload<{
  select: typeof WORKSPACE_FIELDS;
}>;

interface WorkspaceSummaryRow {
  readonly externalId: string;
  readonly archivedAt: Date | null;
  readonly purgedAt: Date | null;
  readonly repositoryProvisioningState: RepositoryProvisioningState | null;
}

const WORKSPACE_SUMMARY_FIELDS = {
  externalId: true,
  archivedAt: true,
  purgedAt: true,
  repositoryProvisioningState: true,
} as const;

/** Thrown when stored data no longer satisfies its own invariants. */
function corrupt(what: string): Error {
  return new Error(`Stored repository creation ${what} is invalid`);
}

function readStoredRequest(row: AttemptRow): CloudRepositoryCreateRequest {
  const parsed = parseCloudRepositoryCreateRequest(row.validatedRequest);
  if (
    !parsed.ok ||
    parsed.request.externalId !== row.externalId ||
    fingerprintCloudRepositoryRequest(parsed.request) !== row.requestFingerprint
  ) {
    throw corrupt('request');
  }
  return parsed.request;
}

function readStoredIdentity(
  row: AttemptRow,
): CloudRepositoryResolvedIdentity | null {
  if (row.resolvedIdentity === null) return null;
  const identity = readIdentity(row.resolvedIdentity);
  if (identity === null || identity.providerRepoId !== row.providerRepoId) {
    throw corrupt('identity');
  }
  return identity;
}

function readStoredErrorCode(
  value: string | null,
): CloudRepositoryFailureCode | null {
  if (value === null) return null;
  return isCloudRepositoryFailureCode(value) ? value : UNKNOWN_STORED_FAILURE;
}

function isWorkspacePhase(phase: CloudRepositoryCreationPhase): boolean {
  return phase === 'WORKSPACE_CREATED' || phase === 'COMPLETE';
}

function lifecycleOf(row: {
  archivedAt: Date | null;
  purgedAt: Date | null;
}): CloudRepositoryWorkspaceLifecycle {
  if (row.purgedAt !== null) return 'purged';
  return row.archivedAt === null ? 'active' : 'archived';
}

function isLive(row: AttemptRow, now: Date): boolean {
  return (
    row.leaseToken !== null &&
    row.leaseExpiresAt !== null &&
    row.leaseExpiresAt.getTime() > now.getTime()
  );
}

function toRecord(
  row: AttemptRow,
  workspace: WorkspaceSummaryRow | null,
  now: Date,
): CloudRepositoryCreationAttemptRecord {
  return {
    externalId: row.externalId,
    request: readStoredRequest(row),
    requestFingerprint: row.requestFingerprint,
    githubAccountId: row.githubAccountId,
    phase: row.phase,
    providerRepoId: row.providerRepoId,
    resolvedIdentity: readStoredIdentity(row),
    errorCode: readStoredErrorCode(row.errorCode),
    workspace:
      workspace === null
        ? null
        : {
            externalId: workspace.externalId,
            lifecycle: lifecycleOf(workspace),
            provisioningState: workspace.repositoryProvisioningState,
          },
    workspaceRemoved: workspace === null && isWorkspacePhase(row.phase),
    leaseExpiresAt: isLive(row, now) ? row.leaseExpiresAt : null,
  };
}

function toFencedAttempt(
  row: AttemptRow,
  leaseToken: string,
): CloudRepositoryFencedAttempt {
  return {
    id: row.id,
    userId: row.userId,
    externalId: row.externalId,
    request: readStoredRequest(row),
    githubAccountId: row.githubAccountId,
    phase: row.phase,
    providerRepoId: row.providerRepoId,
    resolvedIdentity: readStoredIdentity(row),
    cloudWorkspaceId: row.cloudWorkspaceId,
    dispatchedByThisLease:
      row.dispatchLeaseToken !== null && row.dispatchLeaseToken === leaseToken,
  };
}

function toFencedWorkspace(row: WorkspaceRow): CloudRepositoryFencedWorkspace {
  return {
    id: row.id,
    externalId: row.externalId,
    accountId: row.accountId,
    ownerOrganizationId: row.ownerOrganizationId,
    executionKind: row.executionKind,
    repositoryProvisioningState: row.repositoryProvisioningState,
    coreSandboxTemplateId: row.coreSandboxTemplateId,
    sandboxTemplateRevision: row.sandboxTemplateRevision,
  };
}

// ---------------------------------------------------------------------------
// The fence: locks and checks, always in this order
// ---------------------------------------------------------------------------

interface Binding {
  readonly userId: number;
  readonly githubAccountId: string;
  readonly generation: number;
}

/**
 * 1. The connection. FOR SHARE blocks a concurrent Disconnect, reauth or
 * generation bump (each an UPDATE of this row) until commit without
 * serializing this user's other fenced writes against each other.
 */
async function checkConnection(
  tx: Tx,
  binding: Binding,
): Promise<CloudRepositoryFenceRefusal | null> {
  await tx.$queryRaw`SELECT id FROM github_user_connections WHERE user_id = ${binding.userId} FOR SHARE`;
  const connection = await tx.gitHubUserConnection.findUnique({
    where: { userId: binding.userId },
    select: { status: true, githubAccountId: true, generation: true },
  });
  if (connection === null || connection.status === 'DISCONNECTED') {
    return 'github-disconnected';
  }
  if (connection.status === 'NEEDS_REAUTH') return 'github-needs-reauth';
  if (connection.githubAccountId !== binding.githubAccountId) {
    return 'github-identity-changed';
  }
  if (connection.generation !== binding.generation) {
    return 'authorization-superseded';
  }
  return null;
}

/**
 * 2. The attempt, scoped to its owner: another user's key reads as absent and
 * is never locked, so probing a key cannot hold up its owner.
 */
async function lockAttempt(
  tx: Tx,
  userId: number,
  externalId: string,
): Promise<AttemptRow | null> {
  await tx.$queryRaw`SELECT id FROM cloud_repository_creation_attempts WHERE external_id = ${externalId}::uuid AND user_id = ${userId} FOR UPDATE`;
  const row = await tx.cloudRepositoryCreationAttempt.findUnique({
    where: { externalId },
    select: ATTEMPT_FIELDS,
  });
  return row !== null && row.userId === userId ? row : null;
}

function terminalRefusal(row: AttemptRow): CloudRepositoryFenceRefusal | null {
  if (row.phase === 'COMPLETE') return 'attempt-complete';
  if (row.phase === 'CREATE_UNCERTAIN') return 'attempt-uncertain';
  return null;
}

function leaseRefusal(
  row: AttemptRow | null,
  lease: CloudRepositoryCreationLease,
  now: Date,
): CloudRepositoryFenceRefusal | null {
  if (row === null) return 'attempt-not-found';
  const terminal = terminalRefusal(row);
  if (terminal !== null) return terminal;
  if (
    row.leaseToken !== lease.token ||
    row.authorizationGeneration !== lease.authorizationGeneration ||
    row.githubAccountId !== lease.githubAccountId
  ) {
    return 'lease-superseded';
  }
  return isLive(row, now) ? null : 'lease-expired';
}

type WorkspaceCheck =
  | { readonly refusal: CloudRepositoryFenceRefusal }
  | { readonly refusal: null; readonly workspace: WorkspaceRow | null };

/** 3. The linked workspace, under the shared lifecycle lock. */
async function checkWorkspace(
  tx: Tx,
  row: AttemptRow,
): Promise<WorkspaceCheck> {
  if (row.cloudWorkspaceId === null) {
    // A created workspace whose row is gone (FK set null) is never relinked.
    return isWorkspacePhase(row.phase)
      ? { refusal: 'workspace-purged' }
      : { refusal: null, workspace: null };
  }
  await lockCloudWorkspace(tx, row.cloudWorkspaceId);
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: row.cloudWorkspaceId },
    select: WORKSPACE_FIELDS,
  });
  if (workspace === null) return { refusal: 'workspace-purged' };
  switch (lifecycleOf(workspace)) {
    case 'purged':
      return { refusal: 'workspace-purged' };
    case 'archived':
      return { refusal: 'workspace-archived' };
    case 'active':
      return { refusal: null, workspace };
  }
}

interface FenceScope {
  /** Check the GitHub connection first (every publication; not release). */
  readonly connection: boolean;
  /** Check (and lock) the linked workspace's lifecycle. */
  readonly workspace: boolean;
}

const FULL_FENCE: FenceScope = { connection: true, workspace: true };
const LEASE_ONLY: FenceScope = { connection: false, workspace: false };

function refused(refusal: CloudRepositoryFenceRefusal): {
  readonly kind: 'refused';
  readonly refusal: CloudRepositoryFenceRefusal;
} {
  return { kind: 'refused', refusal };
}

function abort(
  refusal: CloudRepositoryFenceRefusal = 'invalid-transition',
): never {
  throw new CloudRepositoryFenceAbort(refusal);
}

async function runFenced<T>(
  db: RootPrismaClient,
  now: () => Date,
  lease: CloudRepositoryCreationLease,
  scope: FenceScope,
  write: (tx: Tx, state: CloudRepositoryFencedState) => Promise<T>,
): Promise<CloudRepositoryFencedResult<T>> {
  assertLease(lease);
  try {
    return await db.$transaction(
      async (tx): Promise<CloudRepositoryFencedResult<T>> => {
        const at = now();
        if (scope.connection) {
          const refusal = await checkConnection(tx, {
            userId: lease.userId,
            githubAccountId: lease.githubAccountId,
            generation: lease.authorizationGeneration,
          });
          if (refusal !== null) return refused(refusal);
        }
        const row = await lockAttempt(tx, lease.userId, lease.externalId);
        const refusal = leaseRefusal(row, lease, at);
        if (row === null || refusal !== null) {
          return refused(refusal ?? 'attempt-not-found');
        }
        let workspace: WorkspaceRow | null = null;
        if (scope.workspace) {
          const check = await checkWorkspace(tx, row);
          if (check.refusal !== null) return refused(check.refusal);
          workspace = check.workspace;
        }
        const value = await write(tx, {
          now: at,
          lease,
          attempt: toFencedAttempt(row, lease.token),
          workspace: workspace === null ? null : toFencedWorkspace(workspace),
        });
        return { kind: 'written', value };
      },
    );
  } catch (error) {
    if (error instanceof CloudRepositoryFenceAbort)
      return refused(error.refusal);
    throw error;
  }
}

/** Every write to a locked attempt also compares the token. */
async function updateLockedAttempt(
  tx: Tx,
  state: CloudRepositoryFencedState,
  data: Prisma.CloudRepositoryCreationAttemptUncheckedUpdateManyInput,
): Promise<void> {
  const written = await tx.cloudRepositoryCreationAttempt.updateMany({
    where: { id: state.attempt.id, leaseToken: state.lease.token },
    data,
  });
  if (written.count !== 1) {
    throw new Error('Locked repository creation attempt changed');
  }
}

const RELEASED = { leaseToken: null, leaseExpiresAt: null } as const;

// ---------------------------------------------------------------------------
// Phase rules
// ---------------------------------------------------------------------------

function identityMatchesRequest(
  identity: CloudRepositoryResolvedIdentity,
  source: CloudRepositorySourceInput,
): boolean {
  switch (source.source) {
    case 'github-picker':
      return (
        identity.providerRepoId === source.providerRepoId &&
        identity.installationId === source.installationId
      );
    case 'create-new':
      return identity.installationId === source.installationId;
    case 'github-url':
      return true;
  }
}

function progressAllowed(
  attempt: CloudRepositoryFencedAttempt,
  progress: CloudRepositoryCreationProgress,
): boolean {
  const createNew = attempt.request.repository.source === 'create-new';
  switch (progress.phase) {
    case 'CREATE_DISPATCHED':
      return createNew && attempt.phase === 'ADMITTED';
    case 'ADMITTED':
      // Only the holder that saw the POST's outcome may undo the dispatch.
      return (
        attempt.phase === 'CREATE_DISPATCHED' &&
        attempt.providerRepoId === null &&
        attempt.dispatchedByThisLease
      );
    case 'CREATE_UNCERTAIN':
      return (
        attempt.phase === 'CREATE_DISPATCHED' && attempt.providerRepoId === null
      );
    case 'IDENTITY_RESOLVED': {
      if (
        !identityMatchesRequest(progress.identity, attempt.request.repository)
      ) {
        return false;
      }
      if (attempt.phase === 'ADMITTED') return !createNew;
      return (
        attempt.phase === 'CREATE_DISPATCHED' &&
        (attempt.providerRepoId === null ||
          attempt.providerRepoId === progress.identity.providerRepoId)
      );
    }
  }
}

function progressData(
  progress: CloudRepositoryCreationProgress,
  leaseToken: string,
): Prisma.CloudRepositoryCreationAttemptUncheckedUpdateManyInput {
  switch (progress.phase) {
    case 'CREATE_DISPATCHED':
      return {
        phase: progress.phase,
        errorCode: null,
        dispatchLeaseToken: leaseToken,
      };
    case 'ADMITTED':
      return {
        phase: progress.phase,
        errorCode: null,
        dispatchLeaseToken: null,
      };
    case 'IDENTITY_RESOLVED':
      return {
        phase: progress.phase,
        providerRepoId: progress.identity.providerRepoId,
        resolvedIdentity: identityJson(progress.identity),
        errorCode: null,
      };
    case 'CREATE_UNCERTAIN':
      return {
        phase: progress.phase,
        errorCode: 'cloud-repository-creation-uncertain',
        ...RELEASED,
      };
  }
}

/** Set-once: a stored id may be repeated, never replaced. */
function setOnce(
  stored: string | null,
  next: string | null,
): { readonly value: string | null; readonly changed: boolean } {
  if (next === null || stored === next)
    return { value: stored, changed: false };
  if (stored !== null) abort();
  return { value: next, changed: true };
}

const VISIBILITY = {
  public: 'PUBLIC',
  private: 'PRIVATE',
  internal: 'INTERNAL',
} as const;

// ---------------------------------------------------------------------------
// Fenced helpers for workspace insertion (A6)
// ---------------------------------------------------------------------------

/**
 * Inside `runFencedAttemptWrite`, after inserting a REPOSITORY workspace
 * (PENDING, with its manifest snapshot) for the attempt's user: inserts its
 * repository rows from the attempt's frozen identity and links the attempt
 * (IDENTITY_RESOLVED -> WORKSPACE_CREATED). A single repository is ordinal 0
 * mounted at its name. A multi-repo root (REG-3023) is ordinal 0 mounted at
 * `workspace`, and child i is ordinal i + 1 at `workspace/repos/<id>`. The
 * GitHub display metadata in `input.repository` is the root's; child i's is
 * `input.children[i]` (without it a child carries none beyond the root's
 * verification time). Throws
 * `CloudRepositoryFenceAbort('invalid-transition')`, rolling the whole write
 * back, unless the attempt is IDENTITY_RESOLVED and unlinked and the
 * workspace is that user's active, PENDING REPOSITORY workspace owned by
 * `input.ownerOrganizationId` (the resolved internal org id; null is
 * Personal).
 */
export async function linkCreationAttemptWorkspace(
  tx: Prisma.TransactionClient,
  state: CloudRepositoryFencedState,
  input: {
    readonly workspaceId: number;
    readonly ownerOrganizationId: number | null;
    readonly repository: CloudWorkspaceRepositoryMetadata;
    readonly children?: readonly CloudWorkspaceRepositoryMetadata[];
  },
): Promise<void> {
  const { attempt } = state;
  const identity = attempt.resolvedIdentity;
  if (
    attempt.phase !== 'IDENTITY_RESOLVED' ||
    attempt.cloudWorkspaceId !== null ||
    identity === null
  ) {
    abort();
  }
  await lockCloudWorkspace(tx, input.workspaceId);
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: input.workspaceId },
    select: {
      ...WORKSPACE_FIELDS,
      account: { select: { userId: true } },
    },
  });
  if (
    workspace === null ||
    workspace.account.userId !== attempt.userId ||
    workspace.ownerOrganizationId !== input.ownerOrganizationId ||
    workspace.executionKind !== 'REPOSITORY' ||
    workspace.repositoryProvisioningState !== 'PENDING' ||
    lifecycleOf(workspace) !== 'active'
  ) {
    abort();
  }
  const { repository } = input;
  const children = identity.children ?? [];
  if (
    input.children !== undefined &&
    input.children.length !== children.length
  ) {
    throw new RangeError('child metadata must match the frozen children');
  }
  const rows = [
    {
      identity,
      subdirectoryName:
        children.length === 0
          ? identity.repoName
          : CLOUD_WORKSPACE_ROOT_SUBDIRECTORY,
      ...repository,
    },
    ...children.map((child, index) => ({
      identity: child,
      subdirectoryName: cloudChildRepositorySubdirectory(child.manifestRepoId),
      ...(input.children?.[index] ?? {
        description: null,
        visibility: null,
        providerUpdatedAt: null,
        verifiedAt: repository.verifiedAt,
      }),
    })),
  ];
  for (const [ordinal, row] of rows.entries()) {
    await tx.cloudWorkspaceRepository.create({
      data: {
        cloudWorkspaceId: workspace.id,
        provider: 'GITHUB',
        host: GITHUB_HOST,
        ownerLogin: row.identity.ownerLogin,
        repoName: row.identity.repoName,
        providerRepoId: row.identity.providerRepoId,
        defaultBranch: row.identity.defaultBranch,
        ordinal,
        verificationState: 'VERIFIED',
        verifiedAt: row.verifiedAt,
        description: row.description,
        visibility: row.visibility === null ? null : VISIBILITY[row.visibility],
        providerUpdatedAt: row.providerUpdatedAt,
        installationId: row.identity.installationId,
        coreProjectSourceId: row.identity.coreProjectSourceId,
        subdirectoryName: row.subdirectoryName,
      },
    });
  }
  await updateLockedAttempt(tx, state, {
    phase: 'WORKSPACE_CREATED',
    cloudWorkspaceId: workspace.id,
    errorCode: null,
  });
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

async function readWorkspaceSummary(
  db: RootPrismaClient,
  workspaceId: number | null,
): Promise<WorkspaceSummaryRow | null> {
  if (workspaceId === null) return null;
  return db.cloudWorkspace.findUnique({
    where: { id: workspaceId },
    select: WORKSPACE_SUMMARY_FIELDS,
  });
}

async function claimCreationAttempt(
  db: RootPrismaClient,
  now: () => Date,
  input: {
    readonly userId: number;
    readonly request: CloudRepositoryCreateRequest;
    readonly githubAccountId: string;
  },
): Promise<CloudRepositoryClaimResult> {
  assertUserId(input.userId);
  assertGitHubId(input.githubAccountId, 'githubAccountId');
  const request = requireNormalizedRequest(input.request);
  const requestFingerprint = fingerprintCloudRepositoryRequest(request);
  // INSERT ... ON CONFLICT DO NOTHING: a concurrent claim of the same key
  // waits for the first insert and then reads the winner below.
  const inserted = await db.cloudRepositoryCreationAttempt.createMany({
    data: [
      {
        externalId: request.externalId,
        userId: input.userId,
        requestFingerprint,
        validatedRequest: requestJson(request),
        githubAccountId: input.githubAccountId,
      },
    ],
    skipDuplicates: true,
  });
  const row = await db.cloudRepositoryCreationAttempt.findUnique({
    where: { externalId: request.externalId },
    select: ATTEMPT_FIELDS,
  });
  if (row === null) {
    throw new Error('Repository creation claim disappeared');
  }
  if (
    row.userId !== input.userId ||
    row.requestFingerprint !== requestFingerprint ||
    row.githubAccountId !== input.githubAccountId
  ) {
    return { kind: 'idempotency-conflict' };
  }
  const workspace = await readWorkspaceSummary(db, row.cloudWorkspaceId);
  return {
    kind: inserted.count === 1 ? 'inserted' : 'existing',
    attempt: toRecord(row, workspace, now()),
  };
}

async function readCreationAttemptByWorkspace(
  db: RootPrismaClient,
  now: () => Date,
  userId: number,
  workspaceExternalId: string,
): Promise<CloudRepositoryCreationAttemptRecord | null> {
  assertUserId(userId);
  if (!isUuid(workspaceExternalId)) return null;
  const workspace = await db.cloudWorkspace.findUnique({
    where: { externalId: canonicalizeUuid(workspaceExternalId) },
    select: {
      id: true,
      ...WORKSPACE_SUMMARY_FIELDS,
      account: { select: { userId: true } },
    },
  });
  if (workspace === null || workspace.account.userId !== userId) return null;
  const row = await db.cloudRepositoryCreationAttempt.findUnique({
    where: { cloudWorkspaceId: workspace.id },
    select: ATTEMPT_FIELDS,
  });
  if (row === null || row.userId !== userId) return null;
  return toRecord(row, workspace, now());
}

async function acquireCreationLease(
  db: RootPrismaClient,
  now: () => Date,
  input: {
    readonly userId: number;
    readonly externalId: string;
    readonly githubAccountId: string;
    readonly generation: number;
  },
): Promise<CloudRepositoryLeaseAcquisition> {
  assertUserId(input.userId);
  assertExternalId(input.externalId);
  assertGitHubId(input.githubAccountId, 'githubAccountId');
  assertGeneration(input.generation);
  return db.$transaction(
    async (tx): Promise<CloudRepositoryLeaseAcquisition> => {
      const at = now();
      const connection = await checkConnection(tx, {
        userId: input.userId,
        githubAccountId: input.githubAccountId,
        generation: input.generation,
      });
      if (connection !== null) return refused(connection);
      const row = await lockAttempt(tx, input.userId, input.externalId);
      if (row === null) return refused('attempt-not-found');
      if (row.githubAccountId !== input.githubAccountId) {
        return refused('github-identity-changed');
      }
      const terminal = terminalRefusal(row);
      if (terminal !== null) return refused(terminal);
      if (isLive(row, at) && row.leaseExpiresAt !== null) {
        return { kind: 'busy', leaseExpiresAt: row.leaseExpiresAt };
      }
      const workspace = await checkWorkspace(tx, row);
      if (workspace.refusal !== null) return refused(workspace.refusal);
      const lease: CloudRepositoryCreationLease = {
        userId: input.userId,
        externalId: input.externalId,
        githubAccountId: input.githubAccountId,
        authorizationGeneration: input.generation,
        token: randomUUID(),
        expiresAt: new Date(at.getTime() + CLOUD_REPOSITORY_CREATION_LEASE_MS),
      };
      const written = await tx.cloudRepositoryCreationAttempt.updateMany({
        where: { id: row.id, leaseToken: row.leaseToken },
        data: {
          leaseToken: lease.token,
          leaseExpiresAt: lease.expiresAt,
          authorizationGeneration: lease.authorizationGeneration,
        },
      });
      if (written.count !== 1) {
        throw new Error('Locked repository creation attempt changed');
      }
      return { kind: 'acquired', lease };
    },
  );
}

async function recordCreationReceipt(
  db: RootPrismaClient,
  lease: CloudRepositoryCreationLease,
  providerRepoId: string,
): Promise<CloudRepositoryReceiptResult> {
  assertLease(lease);
  assertGitHubId(providerRepoId, 'providerRepoId');
  const owner = {
    externalId: lease.externalId,
    userId: lease.userId,
    githubAccountId: lease.githubAccountId,
  };
  // One guarded statement; deliberately neither the token nor the expiry: a
  // takeover may have replaced the lease while the POST was answering.
  const recorded = await db.cloudRepositoryCreationAttempt.updateMany({
    where: { ...owner, phase: 'CREATE_DISPATCHED', providerRepoId: null },
    data: { providerRepoId },
  });
  if (recorded.count === 1) return 'recorded';
  const row = await db.cloudRepositoryCreationAttempt.findUnique({
    where: { externalId: lease.externalId },
    select: { userId: true, githubAccountId: true, providerRepoId: true },
  });
  return row !== null &&
    row.userId === owner.userId &&
    row.githubAccountId === owner.githubAccountId &&
    row.providerRepoId === providerRepoId
    ? 'already-recorded'
    : 'refused';
}

interface RowCoreIds {
  readonly ordinal: number;
  readonly coreProjectId: string | null;
  readonly coreMountId: string | null;
}

function rowCoreIds(
  repositories: readonly CloudRepositoryRowCoreResources[],
): RowCoreIds[] {
  const ordinals = new Set<number>();
  return repositories.map((row) => {
    if (
      !Number.isSafeInteger(row.ordinal) ||
      row.ordinal < 0 ||
      ordinals.has(row.ordinal)
    ) {
      throw new RangeError('ordinal must be a unique non-negative integer');
    }
    ordinals.add(row.ordinal);
    return {
      ordinal: row.ordinal,
      coreProjectId: coreId(row.coreProjectId, 'coreProjectId'),
      coreMountId: coreId(row.coreMountId, 'coreMountId'),
    };
  });
}

/** Checks every row before writing any, so a refusal writes nothing. */
async function recordCoreResources(
  tx: Tx,
  state: CloudRepositoryFencedState,
  resources: {
    readonly coreSandboxTemplateId: string | null;
    readonly repositories: readonly RowCoreIds[];
  },
): Promise<null> {
  const { workspace } = state;
  if (state.attempt.phase !== 'WORKSPACE_CREATED' || workspace === null) {
    abort();
  }
  const stored = await tx.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspace.id },
    select: { id: true, ordinal: true, coreProjectId: true, coreMountId: true },
  });
  const template = setOnce(
    workspace.coreSandboxTemplateId,
    resources.coreSandboxTemplateId,
  );
  const updates = resources.repositories.map((ids) => {
    const repository = stored.find((row) => row.ordinal === ids.ordinal);
    if (repository === undefined) abort();
    const project = setOnce(repository.coreProjectId, ids.coreProjectId);
    const mount = setOnce(repository.coreMountId, ids.coreMountId);
    if (
      mount.value !== null &&
      (project.value === null || template.value === null)
    ) {
      abort();
    }
    return { id: repository.id, project, mount };
  });
  if (template.changed) {
    await tx.cloudWorkspace.updateMany({
      where: { id: workspace.id, coreSandboxTemplateId: null },
      data: { coreSandboxTemplateId: template.value },
    });
  }
  for (const { id, project, mount } of updates) {
    if (project.changed || mount.changed) {
      await tx.cloudWorkspaceRepository.updateMany({
        where: { id },
        data: { coreProjectId: project.value, coreMountId: mount.value },
      });
    }
  }
  return null;
}

async function settle(
  tx: Tx,
  state: CloudRepositoryFencedState,
): Promise<null> {
  const { workspace } = state;
  if (
    state.attempt.phase !== 'WORKSPACE_CREATED' ||
    workspace === null ||
    workspace.executionKind !== 'REPOSITORY' ||
    workspace.coreSandboxTemplateId === null ||
    workspace.sandboxTemplateRevision !== 0 ||
    (workspace.repositoryProvisioningState !== 'PENDING' &&
      workspace.repositoryProvisioningState !== 'FAILED')
  ) {
    abort();
  }
  const manifest = await tx.cloudWorkspace.findUnique({
    where: { id: workspace.id },
    select: {
      manifestCommitSha: true,
      manifestHash: true,
      repositoryManifestSnapshot: true,
    },
  });
  const snapshot = parseCloudManifestSnapshot(
    manifest?.repositoryManifestSnapshot ?? null,
  );
  if (
    manifest === null ||
    snapshot === null ||
    snapshot.commitSha !== manifest.manifestCommitSha ||
    snapshot.hash !== manifest.manifestHash
  ) {
    abort();
  }
  const repositories = await tx.cloudWorkspaceRepository.findMany({
    where: { cloudWorkspaceId: workspace.id },
    select: { coreProjectId: true, coreMountId: true },
  });
  if (
    repositories.length === 0 ||
    repositories.some(
      (repository) =>
        repository.coreProjectId === null || repository.coreMountId === null,
    )
  ) {
    abort();
  }
  const published = await tx.cloudWorkspace.updateMany({
    where: {
      id: workspace.id,
      sandboxTemplateRevision: 0,
      repositoryProvisioningState: { in: ['PENDING', 'FAILED'] },
    },
    data: {
      repositoryProvisioningState: 'READY',
      repositoryProvisioningErrorCode: null,
      sandboxTemplateRevision: READY_TEMPLATE_REVISION,
    },
  });
  if (published.count !== 1) {
    throw new Error('Locked repository workspace changed');
  }
  await updateLockedAttempt(tx, state, {
    phase: 'COMPLETE',
    errorCode: null,
    ...RELEASED,
  });
  return null;
}

async function fail(
  tx: Tx,
  state: CloudRepositoryFencedState,
  errorCode: CloudRepositoryFailureCode,
): Promise<null> {
  await updateLockedAttempt(tx, state, { errorCode, ...RELEASED });
  if (state.workspace !== null) {
    // Never downgrade READY (a READY workspace's attempt is COMPLETE and
    // already refused by the fence; the predicate keeps that true).
    await tx.cloudWorkspace.updateMany({
      where: {
        id: state.workspace.id,
        repositoryProvisioningState: { in: ['PENDING', 'FAILED'] },
      },
      data: {
        repositoryProvisioningState: 'FAILED',
        repositoryProvisioningErrorCode: errorCode,
      },
    });
  }
  return null;
}

/** The Prisma-backed store. Pass a client or clock to override defaults. */
export function createCloudRepositoryStore(
  options: CloudRepositoryStoreOptions = {},
): CloudRepositoryStore {
  const db = options.db ?? prisma;
  const now = options.now ?? ((): Date => new Date());
  const fenced = <T>(
    lease: CloudRepositoryCreationLease,
    scope: FenceScope,
    write: (tx: Tx, state: CloudRepositoryFencedState) => Promise<T>,
  ): Promise<CloudRepositoryFencedResult<T>> =>
    runFenced(db, now, lease, scope, write);

  return {
    claimCreationAttempt: (input) => claimCreationAttempt(db, now, input),
    readCreationAttemptByWorkspace: (userId, workspaceExternalId) =>
      readCreationAttemptByWorkspace(db, now, userId, workspaceExternalId),
    acquireCreationLease: (input) => acquireCreationLease(db, now, input),

    renewCreationLease: (lease) =>
      fenced(lease, FULL_FENCE, async (tx, state) => {
        const expiresAt = new Date(
          state.now.getTime() + CLOUD_REPOSITORY_CREATION_LEASE_MS,
        );
        await updateLockedAttempt(tx, state, { leaseExpiresAt: expiresAt });
        return { ...lease, expiresAt };
      }),

    async releaseCreationLease(lease, errorCode) {
      if (errorCode !== undefined) assertFailureCode(errorCode);
      return fenced(lease, LEASE_ONLY, async (tx, state) => {
        await updateLockedAttempt(tx, state, {
          ...RELEASED,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
        return null;
      });
    },

    async persistCreationProgress(lease, progress) {
      if (progress.phase === 'IDENTITY_RESOLVED') {
        assertIdentity(progress.identity);
      }
      return fenced(lease, FULL_FENCE, async (tx, state) => {
        if (!progressAllowed(state.attempt, progress)) abort();
        await updateLockedAttempt(
          tx,
          state,
          progressData(progress, state.lease.token),
        );
        return progress.phase;
      });
    },

    recordCreationReceipt: (lease, providerRepoId) =>
      recordCreationReceipt(db, lease, providerRepoId),

    async recordRepositoryCoreResources(lease, resources) {
      const ids = {
        coreSandboxTemplateId: coreId(
          resources.coreSandboxTemplateId,
          'coreSandboxTemplateId',
        ),
        repositories: rowCoreIds(resources.repositories),
      };
      return fenced(lease, FULL_FENCE, (tx, state) =>
        recordCoreResources(tx, state, ids),
      );
    },

    settleCreationAttempt: (lease) => fenced(lease, FULL_FENCE, settle),

    async failCreationAttempt(lease, errorCode) {
      assertFailureCode(errorCode);
      return fenced(lease, FULL_FENCE, (tx, state) =>
        fail(tx, state, errorCode),
      );
    },

    runFencedAttemptWrite: (lease, write) => fenced(lease, FULL_FENCE, write),
  };
}
