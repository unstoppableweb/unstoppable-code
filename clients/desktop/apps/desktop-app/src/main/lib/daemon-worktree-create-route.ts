import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WorktreeCreationRefusedError,
  type WorktreeCreationRefusal,
} from '@canopy/core-runtime/node/worktree/create-orchestration';
import {
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeCreateResultSchema,
  CoreWorktreeCreateUnservedDetailsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyHostExecution,
  type CoreWorktreeCreateParams,
  type CoreWorktreeCreateResult,
} from '@canopy/protocol/canopy-core';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import type {
  WorktreeData,
  WorktreeEffectiveOverrides,
  WorktreeGitReadyEvent,
} from '@canopy/desktop-shared/types';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isWritableScope } from './read-only-scope';
import type {
  SingleRepoWorktreeCreationOutcome,
  WorktreeCreationRequest,
} from './worktree-creation';
import type { WorktreeGitReadyHookEvent } from './worktree-git-ready-hooks';
import type { WorktreeMembershipRow } from './worktree-lifecycle-signals';
import type { CreateWorktreeServiceOptions } from './worktree-service';

/**
 * `core.worktree.create` from Electron main to core-daemon (CAN-9912 / CAN-10304).
 *
 * Eligible synchronous single-repository worktree creates from local desktop
 * windows route to the daemon's W5 hosted `core.worktree.create` module on
 * macOS, Linux, and Windows (`win32: true`), including populated workspaces
 * whose caller-known `existingWorktreeIds` names are already present in the
 * persisted worktree list (`worktrees.json`) that the daemon authoritatively
 * reserves. Requests the daemon does not serve yet stay in Electron main
 * before daemon selection: deferred Git setup (`deferGitSetup: true`, until
 * daemon C1b adds deferred checkout and completion/failure/cancellation
 * eventing), multi-repository projects pending `#14790`, caller-keyed creates
 * (`idempotencyKey` or `receiptCaller`, which keep main's W5 keyed receipt
 * boundary and `w5DaemonReceiptCaller` isolation), UUID claims (daemon C1a's
 * `isStorageClean` returns `false` per D18; name claims still route),
 * `baseWorktreeId`, `sidebarItemGroupId`, Bot work-limit holds,
 * `claimedWorktreeName`, caller-only unpersisted `existingWorktreeIds` names,
 * `defaultBranchNaming: 'worktree-id'`, qualified/offline base branch
 * controls, or pre-effect `capability_unavailable` refusals matching
 * `CoreWorktreeCreateUnservedDetailsSchema` (including `field-unserved` for
 * `localSandbox`).
 *
 * Once selected and registered, a latched daemon, one unreachable before send,
 * or a daemon that omits `core.worktree.create` fails closed (`unavailable`,
 * `same_idempotency_key`, `effects: 'none'`) rather than falling back in
 * process. Nothing runs in process after a send: transport disconnect
 * (`client.signal.aborted`), non-aborted transport errors, uncertain daemon
 * errors, result parse or `afterWrite` failures, or an unreadable committed
 * row answer `mayHaveCompleted` with the transmitted idempotency key (never
 * fabricating identity) and retain the prepared daemon request scoped to the
 * originating submission so a retry replays that exact key instead of creating
 * a second worktree.
 *
 * Per CAN-10304 C1a, synchronous routed creates complete Git checkout before
 * answering (`setupPhase: 'git-ready'`). Desktop completion hooks (panel layout
 * seeding, effective scripts/hooks resolution, `beforeGitReady`, `onGitReady`,
 * `publishWorktreeGitReady`, usage recording, `onGitSetupSettled`, and
 * non-blocking detached `startProjectPostCreateSetup`) run before returning so
 * post-create setup scripts never block `onGitReady` or navigation.
 */
export const DAEMON_WORKTREE_CREATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const WORKTREE_CREATE = 'core.worktree.create' as const;

export const WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.create.daemonUnavailable';
export const WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE =
  'core.worktree.create.outcomeUnknown';

const callerContext = new AsyncLocalStorage<CanopyCallerDescriptor>();

/**
 * Binds the current IPC caller around a projected `core.worktree.create` call
 * so `createWorktreeFromSelection` can check caller eligibility without
 * changing its public request shape.
 */
export function runWithWorktreeCreateCaller<T>(
  caller: CanopyCallerDescriptor,
  run: () => Promise<T>,
): Promise<T> {
  return callerContext.run(caller, run);
}

export function currentWorktreeCreateCaller():
  | CanopyCallerDescriptor
  | undefined {
  return callerContext.getStore();
}

export interface DaemonWorktreeCreateClient {
  readonly instruction: (
    operation: typeof WORKTREE_CREATE,
    params: CoreWorktreeCreateParams,
    options?: {
      readonly signal?: AbortSignal;
      readonly execution?: CanopyHostExecution;
    },
  ) => Promise<CoreWorktreeCreateResult>;
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorktreeCreateAfterWriteContext {
  readonly createdWorktreeId?: string;
  readonly previousMembership?: readonly WorktreeMembershipRow[];
}

export interface DaemonWorktreeCreateRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own proven-peer session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorktreeCreateClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Optional per-request Git execution override (defaults to repository-write). */
  readonly execution?: () => CanopyHostExecution;
  /** Snapshots worktree membership rows before a routed create for delta signals. */
  readonly readMembership?: (
    workspaceId: string,
  ) => Promise<readonly WorktreeMembershipRow[]>;
  /**
   * Reads the persisted worktree display names from `worktrees.json` so
   * populated workspaces carrying `existingWorktreeIds` route when every
   * caller-known non-UUID name is already authoritatively reserved on disk.
   */
  readonly readExistingWorktreeNames?: (
    workspaceId: string,
  ) => Promise<ReadonlySet<string>>;
  /** Invalidates main's W5 worktree read cache and runs list side effects. */
  readonly afterWrite: (
    workspaceId: string,
    context?: DaemonWorktreeCreateAfterWriteContext,
  ) => Promise<void>;
  /** Reads the committed worktree row authoritatively after a daemon create. */
  readonly readCreatedRow: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<WorktreeData | undefined>;
  /** Seeds initial panel layout mode before exposing the new worktree. */
  readonly seedPanelLayoutMode?: (
    workspaceId: string,
    worktreeId: string,
    options: CreateWorktreeServiceOptions,
  ) => Promise<void>;
  /** Resolves effective scripts and hooks for the created checkout. */
  readonly resolveWorktreeEffective?: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<WorktreeEffectiveOverrides | undefined>;
  /** Eagerly seeds the code graph when no post-create setup script runs. */
  readonly afterCheckout?: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<void>;
  /** Defers code-graph refresh until detached post-create setup settles. */
  readonly deferCodeGraphRefresh?: (
    workspaceId: string,
    worktreeId: string,
  ) => () => void;
  /** Projects running-setup state until detached post-create setup settles. */
  readonly beginReadyProjection?: (
    workspaceId: string,
    worktreeId: string,
  ) => () => void;
  /** Publishes the main-process git-ready hook to desktop subscribers. */
  readonly publishGitReady?: (event: WorktreeGitReadyHookEvent) => void;
  /** Records the worktree-created usage metric event (best-effort). */
  readonly recordCreatedUsage?: (
    workspaceId: string,
    worktreeId: string,
    createdAt: string,
  ) => Promise<void>;
  /**
   * Starts post-create setup scripts DETACHED (never awaited before returning
   * or before `onGitReady`). Returns true when detached setup was scheduled.
   */
  readonly startPostCreateSetup?: (params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly branchName: string;
    readonly options: CreateWorktreeServiceOptions;
    readonly onFailure: () => void;
    readonly onSettled: () => void;
  }) => boolean;
  /** Called with each routed create's settlement so shutdown can drain it. */
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonWorktreeCreateRoute {
  createSingleRepo(
    request: WorktreeCreationRequest,
    options: CreateWorktreeServiceOptions,
    caller: CanopyCallerDescriptor | undefined,
  ): Promise<SingleRepoWorktreeCreationOutcome | undefined>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonWorktreeCreate(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null && DAEMON_WORKTREE_CREATE_PLATFORMS[platform] === true
  );
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function detailsRecord(
  payload: CanopyErrorPayload,
): Readonly<Record<string, unknown>> | null {
  return typeof payload.details === 'object' &&
    payload.details !== null &&
    !Array.isArray(payload.details)
    ? payload.details
    : null;
}

function daemonUnavailable(
  idempotencyKey: string,
  reason:
    | BackgroundServiceUnreachableReason
    | 'latched'
    | 'operation_unadvertised',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WORKTREE_CREATE_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { idempotencyKey, reason, effects: 'none' },
    retry: { kind: 'same_idempotency_key' },
  });
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WORKTREE_CREATE_OUTCOME_UNKNOWN_CODE,
    message:
      'The worktree create may have completed. Check your worktrees before trying again.',
    details: { idempotencyKey, effects: 'unknown' },
    retry: { kind: 'same_idempotency_key' },
  });
}

function isPreEffectUnserved(payload: CanopyErrorPayload): boolean {
  if (payload.kind !== 'capability_unavailable') return false;
  return CoreWorktreeCreateUnservedDetailsSchema.safeParse(payload.details)
    .success;
}

const CREATION_REFUSAL_REASONS: readonly WorktreeCreationRefusal[] = [
  'branch-reserved',
  'invalid-branch-name',
  'branch-not-found',
  'branch-checked-out',
  'base-not-found',
  'base-task-detached',
  'checkout-reserved',
  'read-only-scope',
  'invalid-selection',
  'unsupported-workspace',
  'invalid-repository-selection',
  'configuration-unavailable',
  'bot-work-limit',
  'bot-work-limit-unreadable',
];

function isCreationRefusalReason(
  value: unknown,
): value is WorktreeCreationRefusal {
  return (
    typeof value === 'string' &&
    CREATION_REFUSAL_REASONS.some((reason) => reason === value)
  );
}

function mapDaemonCreateError(error: unknown): unknown {
  const payload = payloadOf(error);
  if (!payload) return error;

  if (payload.code === 'core.worktree.createAbandoned') {
    return new W5CommitRefusedError('create-abandoned', payload.message);
  }
  if (payload.code === 'core.worktree.idempotencyKeyReused') {
    return new W5CommitRefusedError('key-reused', payload.message);
  }
  if (payload.code === 'core.worktree.requestInProgress') {
    return new W5CommitRefusedError('in-progress', payload.message);
  }
  if (payload.code === 'core.worktree.recoveryRequired') {
    return new W5CommitRefusedError('recovery-required', payload.message);
  }
  if (payload.code === 'core.worktree.outcomeExpired') {
    return new W5CommitRefusedError('outcome-expired', payload.message);
  }

  const details = detailsRecord(payload);
  const reason = details?.reason;
  if (isCreationRefusalReason(reason)) {
    return new WorktreeCreationRefusedError(reason, payload.message);
  }

  if (
    payload.code === 'core.worktree.notFound' ||
    payload.code === 'core.workspace.notFound'
  ) {
    return new WorktreeCreationRefusedError(
      'unsupported-workspace',
      payload.message,
    );
  }
  return error instanceof CanopyClientError
    ? new CanopyOperationError(payload, error)
    : error;
}

/**
 * Error kinds that prove the daemon refused before creating or with a definite
 * terminal outcome, assuming `client.signal.aborted` was already ruled out.
 * `unavailable`, `internal`, and `resource_exhausted` leave the outcome unknown.
 */
const DEFINITE_DAEMON_ERROR_KINDS: ReadonlySet<CanopyErrorPayload['kind']> =
  new Set([
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'not_found',
    'already_exists',
    'conflict',
    'failed_precondition',
    'capability_unavailable',
  ]);

function isDefiniteDaemonError(payload: CanopyErrorPayload): boolean {
  if (payload.code === 'core.worktree.recoveryRequired') return false;
  if (payload.code === 'core.worktree.requestInProgress') return true;
  if (
    (payload.kind === 'cancelled' || payload.kind === 'deadline_exceeded') &&
    payload.retry.kind === 'never'
  ) {
    return true;
  }
  return (
    DEFINITE_DAEMON_ERROR_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

function canRouteSingleRepoCreate(
  request: WorktreeCreationRequest,
  options: CreateWorktreeServiceOptions,
): boolean {
  if (request.workspaceKind !== 'single-repo') return false;
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId))
    return false;
  if (!isWritableScope(request.workspaceId)) return false;
  // Keyed calls keep main's W5 keyed receipt boundary and per-principal
  // `w5DaemonReceiptCaller` isolation so pre-effect fallbacks and retries
  // never cross incompatible receipt namespaces or fingerprints.
  if (
    request.idempotencyKey !== undefined ||
    request.receiptCaller !== undefined
  ) {
    return false;
  }
  // Daemon C1a's `isStorageClean` returns `false` (D18), so UUID claims would
  // silently lose desktop's honor-when-clean semantics; name claims still route.
  if (
    options.claimedWorktreeId !== undefined &&
    isWorktreeUuid(options.claimedWorktreeId)
  ) {
    return false;
  }
  // Main-only lifecycle controls not on the wire protocol stay in process.
  // Deferred Git setup (`deferGitSetup: true`) stays on Electron main until
  // daemon C1b adds deferred checkout plus completion/failure/cancellation
  // eventing (daemon C1a runs Git inline with `deferred: false`).
  if (options.deferGitSetup === true) return false;
  if (options.createdBy !== undefined) return false;
  if (options.claimedWorktreeName !== undefined) return false;
  if (options.sidebarItemGroupId !== undefined) return false;
  if (options.expectedRevision !== undefined) return false;
  if (options.w5BoundaryCommit !== undefined) return false;
  if (options.w5BoundaryAttempt !== undefined) return false;
  if (options.restoreWorktreeUuid !== undefined) return false;
  if (options.defaultBranchNaming === 'worktree-id') return false;
  if (options.allowBaseBranchNetwork === false) return false;
  if (options.existingBranchNamespace !== undefined) return false;
  if (options.baseBranchIsQualified === true) return false;
  if (request.base.kind === 'worktree') return false;
  if (request.base.kind === 'per-repository') return false;
  if (request.branch.kind === 'suggested') return false;
  if (
    request.branch.kind === 'existing' &&
    request.branch.restoreRepoPaths !== undefined
  ) {
    return false;
  }
  return true;
}

function callerReservedWorktreeNames(
  options: CreateWorktreeServiceOptions,
): readonly string[] {
  if (!options.existingWorktreeIds || options.existingWorktreeIds.length === 0)
    return [];
  return options.existingWorktreeIds.filter((id) => !isWorktreeUuid(id));
}

async function allCallerReservedNamesPersisted(
  workspaceId: string,
  callerNames: readonly string[],
  readExistingWorktreeNames:
    | ((workspaceId: string) => Promise<ReadonlySet<string>>)
    | undefined,
): Promise<boolean> {
  if (callerNames.length === 0) return true;
  if (!readExistingWorktreeNames) return false;
  try {
    const persisted = await readExistingWorktreeNames(workspaceId);
    return callerNames.every((name) => persisted.has(name));
  } catch {
    return false;
  }
}

interface UnresolvedCreateSubmission {
  readonly idempotencyKey: string;
  readonly params: CoreWorktreeCreateParams;
  readonly createdAt: number;
}

const MAX_UNRESOLVED_SUBMISSIONS = 128;
const MAX_EXPIRED_SUBMISSIONS = 4_096;
const UNRESOLVED_SUBMISSION_TTL_MS = 60 * 60 * 1_000;

function submissionIdentityOf(
  caller: CanopyCallerDescriptor,
  request: WorktreeCreationRequest,
  serviceOptions: CreateWorktreeServiceOptions,
): string {
  // An untagged invocation is always a new submission. In particular two
  // default creates have identical branch and base selections.
  if (request.submissionId === undefined) return randomUUID();
  return createHash('sha256')
    .update(
      JSON.stringify([
        caller.principalId,
        caller.clientInstanceId,
        request.submissionId,
        request.workspaceId,
        request.branch,
        request.base,
        serviceOptions.claimedWorktreeId ?? null,
      ]),
    )
    .digest('hex');
}

function buildWireParams(
  request: WorktreeCreationRequest,
  options: CreateWorktreeServiceOptions,
  idempotencyKey: string,
): ReturnType<typeof CoreWorktreeCreateParamsSchema.parse> | null {
  const candidate: Record<string, unknown> = {
    workspaceId: request.workspaceId,
    _meta: { idempotencyKey },
  };
  if (request.branch.kind === 'new') {
    candidate.branch = request.branch.branchName;
  } else if (request.branch.kind === 'existing') {
    candidate.existingBranch = request.branch.branchName;
  }
  if (request.base.kind === 'branch') {
    candidate.baseBranch = request.base.baseBranch;
  }
  if (options.claimedWorktreeId !== undefined) {
    candidate.worktreeId = options.claimedWorktreeId;
  }
  const parsed = CoreWorktreeCreateParamsSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function outcomeFromCommittedRow(
  result: CoreWorktreeCreateResult,
  persistedRow: WorktreeData,
  effective: WorktreeEffectiveOverrides | undefined,
): SingleRepoWorktreeCreationOutcome {
  const worktreeId = persistedRow.uuid;
  const branchName = result.branchName ?? persistedRow.branchName;
  const createdAt = persistedRow.createdAt;
  const displayName = persistedRow.displayName;
  const setupPhase =
    result.setupPhase ?? persistedRow.setupPhase ?? 'git-ready';
  const trackedBaseBranch = persistedRow.trackedBaseBranch ?? null;
  return {
    status: 'created',
    workspaceKind: 'single-repo',
    record: {
      worktreeId,
      branchName,
      createdAt,
      setupPhase,
      trackedBaseBranch,
      trackedRepoBaseBranches: {},
      includedRepoIds: null,
    },
    response: {
      id: worktreeId,
      displayName,
      branchName,
      createdAt,
      setupPhase,
      trackedBaseBranch,
      ...(effective?.effectiveScripts !== undefined && {
        effectiveScripts: effective.effectiveScripts,
      }),
      ...(effective?.effectiveHooks !== undefined && {
        effectiveHooks: effective.effectiveHooks,
      }),
    },
  };
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorktreeCreateRoute(
  options: DaemonWorktreeCreateRouteOptions,
): DaemonWorktreeCreateRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected = selectDaemonWorktreeCreate(platform);
  const unresolvedSubmissions = new Map<string, UnresolvedCreateSubmission>();
  const expiredSubmissions = new Map<string, string>();

  const pruneExpiredSubmissions = (now: number): void => {
    for (const [identity, entry] of unresolvedSubmissions) {
      if (now - entry.createdAt >= UNRESOLVED_SUBMISSION_TTL_MS) {
        unresolvedSubmissions.delete(identity);
        expiredSubmissions.set(identity, entry.idempotencyKey);
        if (expiredSubmissions.size > MAX_EXPIRED_SUBMISSIONS) {
          const oldest = expiredSubmissions.keys().next().value;
          if (oldest !== undefined) expiredSubmissions.delete(oldest);
        }
      }
    }
  };

  const runAfterWrite = (
    workspaceId: string,
    context?: DaemonWorktreeCreateAfterWriteContext,
  ): Promise<void> =>
    options.afterWrite(workspaceId, context).catch(() => undefined);

  return {
    async createSingleRepo(request, serviceOptions, caller) {
      // Keep deferred Git setup and other unroutable shapes on main BEFORE
      // daemon selection so deferred requests never depend on daemon health.
      if (!canRouteSingleRepoCreate(request, serviceOptions)) return undefined;
      if (!selected) return undefined;
      if (!isDaemonRoutableWindowCaller(caller)) return undefined;

      const now = Date.now();
      pruneExpiredSubmissions(now);
      const submissionId = submissionIdentityOf(
        caller,
        request,
        serviceOptions,
      );
      const expiredKey = expiredSubmissions.get(submissionId);
      if (expiredKey !== undefined) {
        expiredSubmissions.delete(submissionId);
        throw mayHaveCompleted(expiredKey);
      }

      const held = unresolvedSubmissions.get(submissionId);
      let idempotencyKey: string;
      let params: CoreWorktreeCreateParams;
      if (held !== undefined) {
        idempotencyKey = held.idempotencyKey;
        params = held.params;
      } else {
        const callerNames = callerReservedWorktreeNames(serviceOptions);
        if (
          !(await allCallerReservedNamesPersisted(
            request.workspaceId,
            callerNames,
            options.readExistingWorktreeNames,
          ))
        ) {
          return undefined;
        }
        idempotencyKey = randomUUID();
        const built = buildWireParams(request, serviceOptions, idempotencyKey);
        if (!built) return undefined;
        params = built;
      }

      if (options.reachable && !options.reachable()) {
        throw daemonUnavailable(idempotencyKey, 'latched');
      }

      let client: DaemonWorktreeCreateClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason) {
          options.onFallback?.(reason);
          throw daemonUnavailable(idempotencyKey, reason);
        }
        throw error;
      }

      // Fail closed when the selected daemon omits core.worktree.create: never
      // fall back to in-process creation or Git.
      if (!client.manifest.has('operations', WORKTREE_CREATE)) {
        throw daemonUnavailable(idempotencyKey, 'operation_unadvertised');
      }

      let attempt: UnresolvedCreateSubmission;
      if (held !== undefined) {
        attempt = held;
      } else {
        if (
          request.submissionId !== undefined &&
          unresolvedSubmissions.size >= MAX_UNRESOLVED_SUBMISSIONS
        ) {
          throw new CanopyOperationError({
            kind: 'resource_exhausted',
            message:
              'Too many unresolved worktree creates. Check your worktrees before trying again.',
            retry: { kind: 'after_refresh', resource: 'core.worktree.list' },
          });
        }
        attempt = { idempotencyKey, params, createdAt: now };
        if (request.submissionId !== undefined)
          unresolvedSubmissions.set(submissionId, attempt);
      }

      const settleSubmission = (): void => {
        if (unresolvedSubmissions.get(submissionId) === attempt) {
          unresolvedSubmissions.delete(submissionId);
        }
      };

      const execution =
        options.execution?.() ??
        daemonGitRequestExecution('repository-write', platform ?? undefined);

      const send = (async (): Promise<
        SingleRepoWorktreeCreationOutcome | undefined
      > => {
        const previousMembership = options.readMembership
          ? await options
              .readMembership(request.workspaceId)
              .catch(() => undefined)
          : undefined;

        let raw: unknown;
        try {
          raw = await client.instruction(WORKTREE_CREATE, params, {
            signal: client.signal,
            execution,
          });
        } catch (error) {
          // Check transport abortion BEFORE classifying errors: CanopyClient's
          // shutdown aborts client.signal before failing pending calls and can
          // surface `cancelled`. Post-dispatch disconnect is always uncertain.
          if (client.signal.aborted) {
            await runAfterWrite(request.workspaceId, { previousMembership });
            throw mayHaveCompleted(idempotencyKey);
          }
          const payload = payloadOf(error);
          if (payload && isPreEffectUnserved(payload)) {
            if (held !== undefined) {
              // An earlier attempt was sent under this key; never fall back in
              // process where a second worktree could be created.
              await runAfterWrite(request.workspaceId, { previousMembership });
              throw mayHaveCompleted(idempotencyKey);
            }
            settleSubmission();
            return undefined;
          }
          if (payload && payload.code === 'core.worktree.recoveryRequired') {
            settleSubmission();
            await runAfterWrite(request.workspaceId, { previousMembership });
            throw mapDaemonCreateError(error);
          }
          if (payload && payload.code === 'core.worktree.requestInProgress') {
            throw mapDaemonCreateError(error);
          }
          if (payload && isDefiniteDaemonError(payload)) {
            settleSubmission();
            throw mapDaemonCreateError(error);
          }
          await runAfterWrite(request.workspaceId, { previousMembership });
          throw mayHaveCompleted(idempotencyKey);
        }

        // Result validation, cache invalidation, and authoritative committed
        // row read all run under unknown-outcome protection so a post-commit
        // exception never escapes without the reconciliation key.
        const parsedResult = CoreWorktreeCreateResultSchema.safeParse(raw);
        if (!parsedResult.success) {
          await runAfterWrite(request.workspaceId, { previousMembership });
          throw mayHaveCompleted(idempotencyKey);
        }
        const parsed = parsedResult.data;

        try {
          await options.afterWrite(request.workspaceId, {
            ...(parsed.worktreeId !== undefined && {
              createdWorktreeId: parsed.worktreeId,
            }),
            previousMembership,
          });
        } catch {
          throw mayHaveCompleted(idempotencyKey);
        }

        // Require an authoritative committed row read: never fabricate
        // createdAt or displayName on read failure or absence.
        let persistedRow: WorktreeData | undefined;
        try {
          persistedRow = parsed.worktreeId
            ? await options.readCreatedRow(
                request.workspaceId,
                parsed.worktreeId,
              )
            : undefined;
        } catch {
          throw mayHaveCompleted(idempotencyKey);
        }
        if (
          !parsed.worktreeId ||
          !parsed.branchName ||
          !persistedRow ||
          persistedRow.uuid !== parsed.worktreeId ||
          typeof persistedRow.createdAt !== 'string' ||
          persistedRow.createdAt.length === 0 ||
          typeof persistedRow.displayName !== 'string' ||
          persistedRow.displayName.length === 0
        ) {
          throw mayHaveCompleted(idempotencyKey);
        }

        settleSubmission();

        const worktreeId = persistedRow.uuid;
        const branchName = parsed.branchName;
        const startPostCreateSetup =
          serviceOptions.startPostCreateSetup === true;

        await options.seedPanelLayoutMode?.(
          request.workspaceId,
          worktreeId,
          serviceOptions,
        );

        const worktreeEffective = startPostCreateSetup
          ? await options
              .resolveWorktreeEffective?.(request.workspaceId, worktreeId)
              .catch(() => undefined)
          : undefined;

        const outcome = outcomeFromCommittedRow(
          parsed,
          persistedRow,
          worktreeEffective,
        );

        const releaseCodeGraphRefresh = startPostCreateSetup
          ? options.deferCodeGraphRefresh?.(request.workspaceId, worktreeId)
          : undefined;
        const endReadyProjection = startPostCreateSetup
          ? options.beginReadyProjection?.(request.workspaceId, worktreeId)
          : undefined;
        const releaseHolds = (): void => {
          releaseCodeGraphRefresh?.();
          endReadyProjection?.();
        };

        if (!startPostCreateSetup) {
          await options
            .afterCheckout?.(request.workspaceId, worktreeId)
            .catch(() => undefined);
        }

        const gitReadyEvent: WorktreeGitReadyEvent = {
          projectId: request.workspaceId,
          worktreeId,
          branchName,
          ...(worktreeEffective !== undefined && { worktreeEffective }),
        };

        if (serviceOptions.beforeGitReady) {
          try {
            await serviceOptions.beforeGitReady(gitReadyEvent);
          } catch (error) {
            releaseHolds();
            serviceOptions.onGitFailed?.({
              projectId: request.workspaceId,
              worktreeId,
              error: error instanceof Error ? error.message : String(error),
            });
            serviceOptions.onGitSetupSettled?.({
              projectId: request.workspaceId,
              worktreeId,
              outcome: 'failed',
            });
            throw error;
          }
        }

        serviceOptions.onGitReady?.(gitReadyEvent);
        options.publishGitReady?.({
          ...gitReadyEvent,
          workspaceKind: 'single-repo',
        });

        void options
          .recordCreatedUsage?.(
            request.workspaceId,
            worktreeId,
            persistedRow.createdAt,
          )
          ?.catch(() => undefined);

        const setupStarted =
          startPostCreateSetup &&
          options.startPostCreateSetup?.({
            workspaceId: request.workspaceId,
            worktreeId,
            branchName,
            options: serviceOptions,
            onFailure: () => {
              releaseCodeGraphRefresh?.();
            },
            onSettled: () => {
              endReadyProjection?.();
            },
          }) === true;

        if (!setupStarted) {
          releaseHolds();
        }

        serviceOptions.onGitSetupSettled?.({
          projectId: request.workspaceId,
          worktreeId,
          outcome: 'ready',
        });

        return outcome;
      })();

      options.track?.(send);
      return send;
    },
  };
}

let activeRoute: DaemonWorktreeCreateRoute | null = null;

export function registerDaemonWorktreeCreateRoute(
  route: DaemonWorktreeCreateRoute,
): () => void {
  activeRoute = route;
  return () => {
    if (activeRoute === route) activeRoute = null;
  };
}

export function routeWorktreeCreate(
  request: WorktreeCreationRequest,
  options: CreateWorktreeServiceOptions,
): Promise<SingleRepoWorktreeCreationOutcome | undefined> {
  if (!activeRoute) return Promise.resolve(undefined);
  return activeRoute.createSingleRepo(
    request,
    options,
    currentWorktreeCreateCaller(),
  );
}
