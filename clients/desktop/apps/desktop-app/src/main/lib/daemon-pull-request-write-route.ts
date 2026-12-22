import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { parsePullRequestId } from '@canopy/core-runtime/node/github/pull-request-ids';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import { invalidateGitHubPullRequest } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type {
  CanopyCallerDescriptor,
  CorePullRequest,
  CorePullRequestCreateParams,
  CorePullRequestMergeParams,
  CorePullRequestPatch,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonWorktreeReadUnavailable,
  isLeaseRefusal,
} from '../canopy-runtime/electron-daemon-worktree-access';

/**
 * PR writes use main's proven-peer session and daemon GitHub leases, for
 * every caller main admitted (CAN-9913 R1 DEBT: main vouches for them).
 * An unselected host, unreachable session or absent manifest operation sends
 * nothing and retains compatibility. Create/update/merge and close/reopen also
 * retain their explicit pre-mutation refusal fallback; metadata never falls
 * back once dispatched. Sent writes otherwise return the daemon answer or a
 * typed error. No credential or projection capture crosses this boundary.
 * With `failClosed` (CAN-9913 PR 7.11bg), a latched or unreachable daemon, or
 * a lapsed lease on close/reopen, refuses as `unavailable` instead.
 */

/** Which hosts send a window's pull request writes to the daemon. */
export const DAEMON_PULL_REQUEST_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the spawned daemon's proven peer (CAN-5771 D19).
  win32: true,
};

/** The daemon's refusal before sending anything: it holds no GitHub credential. */
const NO_CREDENTIAL = 'core.pullRequest.noCredential';

export interface DaemonPullRequestWriteClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonPullRequestWriteRouteOptions {
  /** The host's platform; defaults to this host's. */
  readonly platform?: PlatformOperatingSystem | null;
  /** Defaults to {@link DAEMON_PULL_REQUEST_WRITE_PLATFORMS}. */
  readonly platforms?: Readonly<Record<PlatformOperatingSystem, boolean>>;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own write session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonPullRequestWriteClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** A latched or unreachable daemon refuses instead of writing in process. */
  readonly failClosed?: boolean;
  /** Drops main's own cached read of a pull request; defaults to the shared read model's. */
  readonly dropCached?: (pullRequestId: string) => void;
  /** One key per write; tests pin it. */
  readonly idempotencyKey?: () => string;
}

export interface DaemonPullRequestBaseUpdate {
  readonly pullRequestId: string;
  /** The revision the caller read before asking for the update. */
  readonly expectedRevision: number;
  readonly patch: CorePullRequestPatch;
}

export interface DaemonPullRequestWriteRoute {
  /** The created or adopted pull request, or null when nothing was sent. */
  create(
    caller: CanopyCallerDescriptor,
    params: CorePullRequestCreateParams,
  ): Promise<CorePullRequest | null>;
  /** The updated pull request, or null when nothing was sent. */
  update(
    caller: CanopyCallerDescriptor,
    input: DaemonPullRequestBaseUpdate,
  ): Promise<CorePullRequest | null>;
  /**
   * The merged pull request, or null when nothing was sent. `prepare` runs
   * only once a session that serves merge is open; its null sends nothing.
   */
  merge(
    caller: CanopyCallerDescriptor,
    prepare: () => Promise<CorePullRequestMergeParams | null>,
  ): Promise<CorePullRequest | null>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function selectedPlatform(
  options: Pick<DaemonPullRequestWriteRouteOptions, 'platform' | 'platforms'>,
): boolean {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  return (
    platform !== null &&
    (options.platforms ?? DAEMON_PULL_REQUEST_WRITE_PLATFORMS)[platform] ===
      true
  );
}

function payloadOf(
  error: unknown,
): CanopyOperationError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function asOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/** Main's cache keeps no read from before a write the daemon was sent. */
function dropSharedCachedRead(pullRequestId: string): void {
  const identity = parsePullRequestId(pullRequestId);
  if (identity !== null)
    invalidateGitHubPullRequest({
      ...identity.github,
      number: identity.number,
    });
}

/** A sent write whose outcome main cannot know. It is never sent again. */
export function writeMayHaveCompleted(
  idempotencyKey?: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The pull request change may have completed. Refresh before trying again.',
    ...(idempotencyKey === undefined ? {} : { details: { idempotencyKey } }),
    retry:
      idempotencyKey === undefined
        ? { kind: 'after_refresh', resource: 'pull-request' }
        : { kind: 'same_idempotency_key' },
  });
}

/** Nothing was sent: the daemon is unreachable, so retrying is safe. */
export function writeUnavailable(
  idempotencyKey?: string,
): CanopyOperationError {
  const keyed = idempotencyKey !== undefined;
  const error = classifyError(
    new CanopyOperationError({
      ...daemonWorktreeReadUnavailable().payload,
      retry: { kind: keyed ? 'same_idempotency_key' : 'same_request' },
    }),
    'external.background_service_unavailable',
  );
  return markIpcOperationPayload(error, {
    ...error.payload,
    code: keyed
      ? 'core.pullRequest.lifecycleWrite.daemonUnavailable'
      : 'core.pullRequest.write.daemonUnavailable',
    details: { effects: 'none' },
  });
}

/** True for a pre-send daemon outage from pull request read or write routes. */
export function isDaemonPullRequestOutage(error: unknown): boolean {
  const p = payloadOf(error);
  return (
    p?.kind === 'unavailable' &&
    p.code === undefined &&
    (p.retry.kind === 'same_request' || p.retry.kind === 'same_idempotency_key')
  );
}

/**
 * Main's write session, or null to write in process. A latched or unreachable
 * daemon writes in process, or refuses when the route fails closed.
 */
async function attach(
  options: DaemonPullRequestWriteRouteOptions,
  idempotencyKey?: string,
): Promise<DaemonPullRequestWriteClient | null> {
  if (options.reachable?.() !== false) {
    try {
      return await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
    }
  }
  if (options.failClosed) throw writeUnavailable(idempotencyKey);
  return null;
}

/** Failure kinds that do not prove the daemon left GitHub unchanged. */
const UNKNOWN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'internal',
]);

/** Constructing the route makes no daemon contact. */
export function createDaemonPullRequestWriteRoute(
  options: DaemonPullRequestWriteRouteOptions,
): DaemonPullRequestWriteRoute {
  const selected = selectedPlatform(options);
  const mintKey = options.idempotencyKey ?? randomUUID;
  const dropCached = options.dropCached ?? dropSharedCachedRead;

  /** The session, or null to write in process; decided before any send. */
  const open = async (
    operation: string,
  ): Promise<DaemonPullRequestWriteClient | null> => {
    // DEBT(R1, CAN-9913): every caller main admitted (window, relay, Remote
    // Control, agent action, wire) writes on main's own proven-peer session;
    // remove before Dec 24, once callers bind their own daemon identity.
    // DEBT(R1, CAN-9913): an unselected host stays in process (R5); remove
    // before Dec 24.
    if (!selected) return null;
    const client = await attach(options);
    // DEBT(R1, CAN-9913): a daemon this app attached to but did not launch
    // (older daemon, unproven peer, R5) holds no lifecycle grant for this
    // peer and advertises none of the writes, so main writes in process;
    // remove before Dec 24.
    return client?.manifest.has('operations', operation) ? client : null;
  };

  /**
   * One write, sent once: its answer, null for the daemon's no-credential
   * refusal (nothing sent), or the error that is the answer.
   */
  const sent = async (
    client: DaemonPullRequestWriteClient,
    pullRequestId: string | null,
    send: () => Promise<CorePullRequest>,
  ): Promise<CorePullRequest | null> => {
    let written: CorePullRequest | undefined;
    try {
      written = await send();
      return written;
    } catch (error) {
      const payload = payloadOf(error);
      // DEBT(R1, CAN-9913): before any GitHub request, a daemon with no
      // credential lets main write with the GitHub CLI; remove before Dec 24.
      if (payload?.code === NO_CREDENTIAL && !client.signal.aborted)
        return null;
      if (pullRequestId !== null) dropCached(pullRequestId);
      if (
        client.signal.aborted ||
        options.unreachableReason(error) !== null ||
        payload === undefined ||
        payload.retry.kind === 'same_idempotency_key' ||
        UNKNOWN_OUTCOME_KINDS.has(payload.kind)
      )
        throw writeMayHaveCompleted();
      throw asOperationError(error);
    } finally {
      if (written !== undefined) dropCached(written.pullRequestId);
    }
  };

  const callOptions = (
    client: DaemonPullRequestWriteClient,
  ): {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  } => ({
    signal: client.signal,
    metadata: { idempotencyKey: mintKey() },
  });

  return {
    async create(caller, params) {
      const client = await open('core.pullRequest.create');
      return (
        client &&
        sent(client, null, () =>
          client.instruction(
            'core.pullRequest.create',
            params,
            callOptions(client),
          ),
        )
      );
    },
    async update(caller, input) {
      const client = await open('core.pullRequest.update');
      return (
        client &&
        sent(client, input.pullRequestId, () =>
          client.instruction(
            'core.pullRequest.update',
            {
              pullRequestId: input.pullRequestId,
              expectedRevision: input.expectedRevision,
              patch: input.patch,
            },
            callOptions(client),
          ),
        )
      );
    },
    async merge(caller, prepare) {
      const client = await open('core.pullRequest.merge');
      const params = client && (await prepare());
      return (
        client &&
        params &&
        sent(client, params.pullRequestId, () =>
          client.instruction(
            'core.pullRequest.merge',
            params,
            callOptions(client),
          ),
        )
      );
    },
  };
}

let active: DaemonPullRequestWriteRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonPullRequestWriteRoute(
  route: DaemonPullRequestWriteRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/**
 * The daemon's created pull request, or null to create in process.
 * DEBT(R1, CAN-9913): with no route registered (composition not run), the
 * write stays in process; remove before Dec 24.
 */
export function routePullRequestCreate(
  caller: CanopyCallerDescriptor,
  params: CorePullRequestCreateParams,
): Promise<CorePullRequest | null> {
  return active ? active.create(caller, params) : Promise.resolve(null);
}

/** The daemon's updated pull request, or null to update in process. */
export function routePullRequestBaseUpdate(
  caller: CanopyCallerDescriptor,
  input: DaemonPullRequestBaseUpdate,
): Promise<CorePullRequest | null> {
  return active ? active.update(caller, input) : Promise.resolve(null);
}

/** The daemon's merged pull request, or null to merge in process. */
export function routePullRequestMerge(
  caller: CanopyCallerDescriptor,
  prepare: () => Promise<CorePullRequestMergeParams | null>,
): Promise<CorePullRequest | null> {
  return active ? active.merge(caller, prepare) : Promise.resolve(null);
}

/**
 * Main's PR lifecycle and metadata writes share one lazy proven-peer session.
 * No metadata write falls back after dispatch; ambiguity preserves its key.
 * Close/reopen retain their existing explicit pre-mutation refusal fallback.
 */

/** Close/reopen compatibility refusals that prove no mutation was sent. */
const LEASE_NOT_FOUND = 'core.client.lease.notFound';
const IN_PROCESS_REFUSALS: ReadonlySet<string> = new Set([
  LEASE_NOT_FOUND,
  'core.pullRequest.noCredential',
  'core.pullRequest.notSent',
]);

export type DaemonPullRequestLifecycleWriteRouteOptions = Omit<
  DaemonPullRequestWriteRouteOptions,
  'idempotencyKey'
>;

/** Metadata writes share the lifecycle transport, with no post-send fallback. */
export type DaemonPullRequestWriteOperation =
  | 'core.pullRequest.close'
  | 'core.pullRequest.reopen'
  | 'core.pullRequest.labels.replace'
  | 'core.pullRequest.reviewers.request';

export interface DaemonPullRequestLifecycleWriteRoute {
  write<T>(
    operation: DaemonPullRequestWriteOperation,
    pullRequestId: string,
    fn: (client: DaemonPullRequestWriteClient) => Promise<T>,
    idempotencyKey?: string,
  ): Promise<T | null>;
  /** Refuses a latched or unreachable daemon before a caller's pre-close side effect. */
  preflight?(): Promise<void>;
}

/** Constructing the route makes no daemon contact. */
export function createDaemonPullRequestLifecycleWriteRoute(
  options: DaemonPullRequestLifecycleWriteRouteOptions,
): DaemonPullRequestLifecycleWriteRoute {
  const selected = selectedPlatform(options);
  const dropCached = options.dropCached ?? dropSharedCachedRead;

  return {
    async preflight() {
      if (selected && options.failClosed) await attach(options);
    },
    async write(operation, pullRequestId, fn, idempotencyKey) {
      const metadataWrite =
        operation !== 'core.pullRequest.close' &&
        operation !== 'core.pullRequest.reopen';
      if (!selected) return null;
      const client = await attach(options, idempotencyKey);
      // A daemon this app attached to but did not launch holds no lifecycle
      // grant for this peer, and advertises none of the lifecycle writes.
      if (!client?.manifest.has('operations', operation)) return null;
      try {
        const value = await fn(client);
        dropCached(pullRequestId);
        return value;
      } catch (error) {
        const payload = payloadOf(error);
        const code = payload?.code ?? '';
        if (!metadataWrite) {
          // A lapsed lease sent nothing; failing closed, it is no fallback.
          if (
            options.failClosed &&
            (code === LEASE_NOT_FOUND || isLeaseRefusal(error))
          )
            throw writeUnavailable(idempotencyKey);
          // DEBT(R1, CAN-9913): close/reopen alone keep their no-mutation
          // fallback (no credential, not sent); remove before Dec 24.
          if (IN_PROCESS_REFUSALS.has(code)) return null;
        }
        dropCached(pullRequestId);
        // Definitive refusals propagate, even on a closed session. Only an
        // ambiguous outcome needs the original key for reconciliation.
        if (
          payload !== undefined &&
          payload.retry.kind !== 'same_idempotency_key' &&
          (!UNKNOWN_OUTCOME_KINDS.has(payload.kind) ||
            payload.retry.kind === 'same_request')
        ) {
          throw asOperationError(error);
        }
        const reason = options.unreachableReason(error);
        if (client.signal.aborted || reason !== null) {
          options.onFallback?.(reason ?? 'connection_lost');
        }
        throw writeMayHaveCompleted(metadataWrite ? idempotencyKey : undefined);
      }
    },
  };
}

let activeLifecycleRoute: DaemonPullRequestLifecycleWriteRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonPullRequestLifecycleWriteRoute(
  route: DaemonPullRequestLifecycleWriteRoute,
): () => void {
  activeLifecycleRoute = route;
  return (): void => {
    if (activeLifecycleRoute === route) activeLifecycleRoute = null;
  };
}

/** One PR lifecycle write: the daemon's answer when selected, else `inProcess`. */
export async function writePullRequestLifecycleOnDaemon<T>(
  operation: DaemonPullRequestWriteOperation,
  pullRequestId: string,
  write: (client: DaemonPullRequestWriteClient) => Promise<T>,
  inProcess: () => Promise<T>,
  idempotencyKey?: string,
): Promise<T> {
  // DEBT(R1, CAN-9913): no registered route (composition not run) and the
  // route's null (R5 host, no credential, not sent) stay in process; remove
  // before Dec 24.
  if (activeLifecycleRoute === null) return inProcess();
  const result = await activeLifecycleRoute.write(
    operation,
    pullRequestId,
    write,
    idempotencyKey,
  );
  return result !== null ? result : inProcess();
}

/**
 * Refuses any routed caller's lifecycle write before its pre-close side
 * effect when the daemon is down (CAN-9913).
 */
export async function preflightPullRequestLifecycleWrite(): Promise<void> {
  await activeLifecycleRoute?.preflight?.();
}
