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

export const DAEMON_PULL_REQUEST_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const NO_CREDENTIAL = 'core.pullRequest.noCredential';

export interface DaemonPullRequestWriteClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonPullRequestWriteRouteOptions {
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonPullRequestWriteClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonPullRequestBaseUpdate {
  readonly pullRequestId: string;
  readonly expectedRevision: number;
  readonly patch: CorePullRequestPatch;
}

export interface DaemonPullRequestWriteRoute {
  create(
    caller: CanopyCallerDescriptor,
    params: CorePullRequestCreateParams,
  ): Promise<CorePullRequest | null>;
  update(
    caller: CanopyCallerDescriptor,
    input: DaemonPullRequestBaseUpdate,
  ): Promise<CorePullRequest | null>;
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

function selectedPlatform(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PULL_REQUEST_WRITE_PLATFORMS[platform] === true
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

function dropSharedCachedRead(pullRequestId: string): void {
  const identity = parsePullRequestId(pullRequestId);
  if (identity !== null)
    invalidateGitHubPullRequest({
      ...identity.github,
      number: identity.number,
    });
}

function writeMayHaveCompleted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The pull request change may have completed. Refresh before trying again.',
    retry: { kind: 'after_refresh', resource: 'pull-request' },
  });
}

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

export function isDaemonPullRequestOutage(error: unknown): boolean {
  const p = payloadOf(error);
  return (
    p?.kind === 'unavailable' &&
    p.code === undefined &&
    (p.retry.kind === 'same_request' || p.retry.kind === 'same_idempotency_key')
  );
}

async function attach(
  options: DaemonPullRequestWriteRouteOptions,
  idempotencyKey?: string,
): Promise<DaemonPullRequestWriteClient> {
  if (selectedPlatform() && options.reachable?.() !== false) {
    try {
      return await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
    }
  }
  throw writeUnavailable(idempotencyKey);
}

const UNKNOWN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'internal',
]);

export function createDaemonPullRequestWriteRoute(
  options: DaemonPullRequestWriteRouteOptions,
): DaemonPullRequestWriteRoute {
  const open = async (
    operation: string,
  ): Promise<DaemonPullRequestWriteClient | null> => {
    const client = await attach(options);
    return client.manifest.has('operations', operation) ? client : null;
  };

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
      if (payload?.code === NO_CREDENTIAL && !client.signal.aborted)
        return null;
      if (pullRequestId !== null) dropSharedCachedRead(pullRequestId);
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
      if (written !== undefined) dropSharedCachedRead(written.pullRequestId);
    }
  };

  const callOptions = (
    client: DaemonPullRequestWriteClient,
  ): {
    readonly signal: AbortSignal;
    readonly metadata: { readonly idempotencyKey: string };
  } => ({
    signal: client.signal,
    metadata: { idempotencyKey: randomUUID() },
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

export function registerDaemonPullRequestWriteRoute(
  route: DaemonPullRequestWriteRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

export async function routePullRequestCreate(
  caller: CanopyCallerDescriptor,
  params: CorePullRequestCreateParams,
): Promise<CorePullRequest | null> {
  if (active === null) throw writeUnavailable();
  return active.create(caller, params);
}

export async function routePullRequestBaseUpdate(
  caller: CanopyCallerDescriptor,
  input: DaemonPullRequestBaseUpdate,
): Promise<CorePullRequest | null> {
  if (active === null) throw writeUnavailable();
  return active.update(caller, input);
}

export async function routePullRequestMerge(
  caller: CanopyCallerDescriptor,
  prepare: () => Promise<CorePullRequestMergeParams | null>,
): Promise<CorePullRequest | null> {
  if (active === null) throw writeUnavailable();
  return active.merge(caller, prepare);
}

const LEASE_NOT_FOUND = 'core.client.lease.notFound';

export type DaemonPullRequestWriteOperation = 'core.pullRequest.close';

export interface DaemonPullRequestLifecycleWriteRoute {
  write<T>(
    operation: DaemonPullRequestWriteOperation,
    pullRequestId: string,
    fn: (client: DaemonPullRequestWriteClient) => Promise<T>,
    idempotencyKey?: string,
  ): Promise<T | null>;
  preflight(): Promise<void>;
}

export function createDaemonPullRequestLifecycleWriteRoute(
  options: DaemonPullRequestWriteRouteOptions,
): DaemonPullRequestLifecycleWriteRoute {
  return {
    async preflight() {
      await attach(options);
    },
    async write(operation, pullRequestId, fn, idempotencyKey) {
      const client = await attach(options, idempotencyKey);
      if (!client.manifest.has('operations', operation)) return null;
      try {
        const value = await fn(client);
        dropSharedCachedRead(pullRequestId);
        return value;
      } catch (error) {
        const payload = payloadOf(error);
        const code = payload?.code ?? '';
        if (code === LEASE_NOT_FOUND || isLeaseRefusal(error))
          throw writeUnavailable(idempotencyKey);
        if (code === NO_CREDENTIAL) return null;
        dropSharedCachedRead(pullRequestId);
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
        throw writeMayHaveCompleted();
      }
    },
  };
}

let activeLifecycleRoute: DaemonPullRequestLifecycleWriteRoute | null = null;

export function registerDaemonPullRequestLifecycleWriteRoute(
  route: DaemonPullRequestLifecycleWriteRoute,
): () => void {
  activeLifecycleRoute = route;
  return (): void => {
    if (activeLifecycleRoute === route) activeLifecycleRoute = null;
  };
}

export async function writePullRequestLifecycleOnDaemon<T>(
  operation: DaemonPullRequestWriteOperation,
  pullRequestId: string,
  write: (client: DaemonPullRequestWriteClient) => Promise<T>,
  inProcess: () => Promise<T>,
  idempotencyKey?: string,
): Promise<T> {
  if (activeLifecycleRoute === null) throw writeUnavailable(idempotencyKey);
  const result = await activeLifecycleRoute.write(
    operation,
    pullRequestId,
    write,
    idempotencyKey,
  );
  return result !== null ? result : inProcess();
}

export async function preflightPullRequestLifecycleWrite(): Promise<void> {
  if (activeLifecycleRoute === null) throw writeUnavailable();
  await activeLifecycleRoute.preflight();
}
