import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientStreamOptions,
} from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyStreamFrame,
  type CanopyStreamHandle,
  type CanopyStreamOptions,
} from '@canopy/core-runtime';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  WorkerFilesystemWatchErrorSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyStreamEnd,
  type CanopyStreamItem,
  type CanopyWorkspaceScope,
  type WorkerFilesystemWatchParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import { DAEMON_FILES_EXCLUDED_WORKSPACE_IDS } from './daemon-files-route';
import type {
  DaemonFilesRouteOptions,
  DaemonFilesRouteSender,
} from './daemon-files-route';
import { isReadLeaseLost } from './daemon-read-lease';
import {
  isLocalWindowCaller,
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from './daemon-read-route-guard';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

type Item = CanopyStreamItem<'worker.filesystem.watch'>;
type End = CanopyStreamEnd<'worker.filesystem.watch'>;
type Frame = CanopyStreamFrame<Item, End>;
type WatchError = NonNullable<End['error']>;
type Handle = CanopyStreamHandle<Item, End>;

export const DAEMON_WATCH_PLATFORMS: Readonly<
  Record<ReadRoutePlatform, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function isDaemonWatchSelected(
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  return platform !== null && DAEMON_WATCH_PLATFORMS[platform] === true;
}

export interface DaemonWatchClient {
  readonly signal?: AbortSignal;
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'has'>;
  openStream(
    name: 'worker.filesystem.watch',
    params: WorkerFilesystemWatchParams,
    options?: CanopyClientStreamOptions<Frame>,
  ): Promise<Handle>;
}

export interface DaemonWatchRouteOptions extends Pick<
  DaemonFilesRouteOptions,
  'lifetime' | 'workspaceType' | 'resolveWorktreeTargetIds'
> {
  readonly hostContext: () => Promise<{ readonly authorityId: string }>;
  readonly connections: () => {
    get(
      caller: CanopyCallerDescriptor,
      owner: AbortSignal,
    ): Promise<{
      readonly client: DaemonWatchClient;
    }>;
  };
  readonly isCurrentBridge: (
    sender: DaemonFilesRouteSender,
    controllerDeviceId: string,
  ) => boolean;
  readonly waitToReopen: (
    signal: AbortSignal,
    attempt?: number,
  ) => Promise<void>;
  readonly platform?: ReadRoutePlatform | null;
  readonly now?: () => number;
  readonly reachability?: {
    readonly isLatched: () => boolean;
    readonly noteFallback: (reason: BackgroundServiceUnreachableReason) => void;
  };
}

export interface DaemonWatchRequest {
  readonly sender: DaemonFilesRouteSender;
  readonly onReopening?: () => void;
  readonly onRecovered?: () => void;
}

export interface OpenedDaemonWatch {
  readonly handle: Handle;
  readonly started: Promise<'watching' | 'waiting'>;
}

export interface DaemonWatchRoute {
  readonly waitToReopen: DaemonWatchRouteOptions['waitToReopen'];
  open(
    params: WorkerFilesystemWatchParams,
    options: CanopyStreamOptions<Frame>,
    request: DaemonWatchRequest,
  ): Promise<OpenedDaemonWatch>;
}

export const UNREACHABLE_REOPENS_BEFORE_NOTICE = 5;
export const MAX_REFUSED_REOPENS = 5;
export const STABLE_REATTACH_MS = 30_000;

const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const PASSING_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'unavailable',
  'resource_exhausted',
  'cancelled',
  'deadline_exceeded',
]);
const CLOSED: WatchError = {
  kind: 'cancelled',
  message: 'The filesystem watch was closed.',
  retry: { kind: 'never' },
};

function refused(
  kind: 'permission_denied' | 'failed_precondition' | 'capability_unavailable',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The background service is unavailable.',
    retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
  });
}

function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function payloadOf(error: unknown): WatchError {
  const parsed = WorkerFilesystemWatchErrorSchema.safeParse(
    errorPayload(error),
  );
  return parsed.success
    ? parsed.data
    : {
        kind: 'internal',
        message: 'The daemon filesystem watch failed.',
        retry: { kind: 'never' },
      };
}

function mayPass(error: unknown): boolean {
  if (daemonUnreachableReason(error) !== null || isReadLeaseLost(error))
    return true;
  const payload = errorPayload(error);
  return (
    payload !== undefined &&
    (PASSING_KINDS.has(payload.kind) ||
      payload.code === 'worker.filesystem.watch.snapshotRequired' ||
      (payload.kind === 'not_found' &&
        payload.code === undefined &&
        payload.message === LEASE_EXPIRED_MESSAGE))
  );
}

interface WatchTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly fileRootId: string;
}

export function createDaemonWatchRoute(
  route: DaemonWatchRouteOptions,
): DaemonWatchRoute {
  const now = route.now ?? Date.now;

  const admits = (
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): boolean => {
    if (isLocalWindowCaller(caller, sender.id)) return true;
    const bridge = remoteBridgeOfCaller(caller);
    return (
      bridge !== null &&
      bridge.bridgeId === sender.id &&
      caller.interfaceKind === 'desktop' &&
      caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
      caller.grants.includes('worker.filesystem.read') &&
      route.isCurrentBridge(sender, bridge.controllerDeviceId)
    );
  };

  const targetOf = (
    scope: CanopyWorkspaceScope,
    fileRootId: string,
  ): WatchTarget | null => {
    const { workspaceId, worktreeId, ...selectors } = scope;
    if (
      workspaceId === undefined ||
      worktreeId === undefined ||
      Object.values(selectors).some((value) => value !== undefined)
    )
      return null;
    if (isBotProjectId(workspaceId))
      return { workspaceId, worktreeId, fileRootId };
    const resolved = route.resolveWorktreeTargetIds(workspaceId, worktreeId);
    if (
      !resolved ||
      isBotProjectId(resolved.projectId) ||
      DAEMON_FILES_EXCLUDED_WORKSPACE_IDS.has(resolved.projectId)
    )
      return null;
    const target = {
      workspaceId: resolved.projectId,
      worktreeId: resolved.worktreeId,
    };
    if (resolved.projectId === workspaceId || fileRootId !== workspaceId)
      return { ...target, fileRootId };
    const type = route.workspaceType(resolved.projectId);
    return {
      ...target,
      fileRootId:
        type === 'cowork'
          ? COWORK_WORKSPACE_FILE_ROOT_ID
          : type === 'multi-repo'
            ? WORKSPACE_ROOT_REPO_ID
            : resolved.projectId,
    };
  };

  const admittedTarget = (
    params: WorkerFilesystemWatchParams,
    caller: CanopyCallerDescriptor,
    sender: DaemonFilesRouteSender,
  ): WatchTarget => {
    if (!admits(caller, sender))
      throw refused(
        'permission_denied',
        'This window may not watch files on this computer.',
      );
    const target = targetOf(params.scope, params.fileRootId);
    if (!target)
      throw refused(
        'failed_precondition',
        'This filesystem watch has no daemon route.',
      );
    return target;
  };

  return {
    waitToReopen: route.waitToReopen,
    open(params, options, request): Promise<OpenedDaemonWatch> {
      const platform =
        route.platform === undefined
          ? resolveReadRoutePlatform()
          : route.platform;
      if (!isDaemonWatchSelected(platform))
        throw refused(
          'failed_precondition',
          'This filesystem watch has no daemon route.',
        );
      const { sender } = request;
      admittedTarget(params, options.caller, sender);

      const stop = new AbortController();
      const closed = options.signal
        ? AbortSignal.any([stop.signal, options.signal])
        : stop.signal;
      const listeners = new Set<(frame: Frame) => void>();
      if (options.onFrame) listeners.add(options.onFrame);
      let consumption: 'push' | 'pull' | undefined = options.onFrame
        ? 'push'
        : undefined;
      let draining = false;
      let stopped = false;
      const pending: Frame[] = [];
      let wake: (() => void) | undefined;
      const localEpoch = `electron-watch-${randomUUID()}`;
      let resolveStarted: (state: 'watching' | 'waiting') => void = () =>
        undefined;
      let rejectStarted: (error: Error) => void = () => undefined;
      const started = new Promise<'watching' | 'waiting'>((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
      });
      void started.catch(() => undefined);

      const drain = (): void => {
        if (draining) return;
        draining = true;
        try {
          while (listeners.size && pending.length) {
            const frame = pending.shift();
            if (!frame) continue;
            for (const listener of Array.from(listeners)) {
              try {
                listener(frame);
              } catch {}
            }
          }
        } finally {
          draining = false;
        }
      };
      const emit = (frame: Frame): void => {
        if (pending.length >= 1024 && frame.kind === 'item') {
          finish({
            kind: 'resource_exhausted',
            message: 'The filesystem watch consumer fell behind.',
            retry: { kind: 'after_refresh', resource: 'filesystem-watch' },
          });
          return;
        }
        pending.push(frame);
        wake?.();
        wake = undefined;
        drain();
      };
      const finish = (error: WatchError): void => {
        if (stopped) return;
        stopped = true;
        closed.removeEventListener('abort', onClosed);
        rejectStarted(new CanopyOperationError(error));
        stop.abort();
        pending.length = 0;
        emit({
          kind: 'end',
          cursor: { daemonEpoch: localEpoch, sequence: 1 },
          outcome: error.kind === 'cancelled' ? 'cancelled' : 'error',
          error,
        });
      };
      const onClosed = (): void => finish(CLOSED);

      const watchOnce = async (
        owner: AbortSignal,
        reopening: boolean,
        onAttached: () => void,
      ): Promise<unknown> => {
        const signal = AbortSignal.any([closed, owner]);
        const target = admittedTarget(params, options.caller, sender);
        if (route.reachability?.isLatched()) throw unavailable();
        let host: { readonly authorityId: string };
        try {
          host = await route.hostContext();
        } catch (error) {
          throw signal.aborted
            ? error
            : markUnreachable(error, 'host_unavailable');
        }
        signal.throwIfAborted();
        const { client } = await route
          .connections()
          .get({ ...options.caller, authorityId: host.authorityId }, owner);
        signal.throwIfAborted();
        admittedTarget(params, options.caller, sender);
        if (
          client.manifest &&
          !client.manifest.has('streams', 'worker.filesystem.watch')
        )
          throw refused(
            'capability_unavailable',
            'The daemon does not serve filesystem watches.',
          );
        const { cursor, ...rest } = params;
        let live = true;
        let settle: (failure: unknown) => void = () => undefined;
        const ended = new Promise<unknown>((resolve) => {
          settle = (failure): void => {
            live = false;
            resolve(failure);
          };
        });
        const onAbort = (): void => settle(unavailable());
        signal.addEventListener('abort', onAbort, { once: true });
        let handle: Handle | undefined;
        try {
          handle = await client.openStream(
            'worker.filesystem.watch',
            {
              ...rest,
              ...(!reopening && cursor !== undefined && { cursor }),
              fileRootId: target.fileRootId,
              scope: {
                workspaceId: target.workspaceId,
                worktreeId: target.worktreeId,
                authorityId: host.authorityId,
              },
            },
            {
              signal,
              metadata: options.metadata,
              onFrame: (frame): void => {
                if (!live) return;
                if (frame.kind === 'item') emit(frame);
                else
                  settle(
                    frame.error
                      ? new CanopyOperationError(frame.error)
                      : unavailable(),
                  );
              },
            },
          );
          if (live) onAttached();
          return await ended;
        } catch (error) {
          throw !signal.aborted && client.signal?.aborted
            ? markUnreachable(error, 'connection_lost')
            : error;
        } finally {
          live = false;
          signal.removeEventListener('abort', onAbort);
          handle?.close();
        }
      };

      const keepWatching = async (): Promise<void> => {
        const state = {
          attempt: 0,
          refusals: 0,
          unreachable: 0,
          reached: false,
          waiting: false,
        };
        while (!stopped) {
          const owner = route.lifetime.ownerFor(sender);
          if (owner.aborted) return finish(CLOSED);
          const opened: { at?: number } = {};
          let failure: unknown;
          try {
            failure = await watchOnce(owner, state.reached, () => {
              opened.at = now();
              state.reached = true;
              state.unreachable = 0;
              resolveStarted('watching');
              if (!state.waiting) return;
              state.waiting = false;
              request.onRecovered?.();
            });
          } catch (error) {
            failure = error;
          }
          if (stopped) return;
          if (route.lifetime.ownerFor(sender).aborted) return finish(CLOSED);
          if (
            opened.at !== undefined &&
            now() - opened.at >= STABLE_REATTACH_MS
          ) {
            state.attempt = 0;
            state.refusals = 0;
          }
          if (!owner.aborted) {
            const reason = daemonUnreachableReason(failure);
            if (reason !== null) {
              state.unreachable += 1;
              if (
                !state.reached ||
                state.unreachable === UNREACHABLE_REOPENS_BEFORE_NOTICE
              )
                route.reachability?.noteFallback(reason);
            }
            if (!mayPass(failure)) {
              state.refusals += 1;
              if (!state.reached || state.refusals > MAX_REFUSED_REOPENS)
                return finish(payloadOf(failure));
            }
          }
          state.waiting = true;
          request.onReopening?.();
          resolveStarted('waiting');
          await route.waitToReopen(closed, state.attempt);
          state.attempt += 1;
        }
      };

      const handle: Handle = {
        requestId: randomUUID(),
        openResult: {
          subscriptionId: randomUUID(),
          acceptedCursor: params.cursor ?? null,
        },
        frames: {
          async *[Symbol.asyncIterator](): AsyncGenerator<Frame> {
            if (consumption === 'push')
              throw new Error('Stream frames are consumed by onFrame.');
            consumption = 'pull';
            while (true) {
              const frame = pending.shift();
              if (frame) {
                yield frame;
                if (frame.kind === 'end') return;
              } else if (stopped) return;
              else
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
            }
          },
        },
        onFrame(next): () => void {
          if (consumption === 'pull')
            throw new Error(
              'Stream frames are consumed by the frames iterator.',
            );
          consumption = 'push';
          listeners.add(next);
          drain();
          return (): void => {
            listeners.delete(next);
          };
        },
        close: onClosed,
      };
      if (closed.aborted) onClosed();
      else {
        closed.addEventListener('abort', onClosed, { once: true });
        void keepWatching().catch((error: unknown) => finish(payloadOf(error)));
      }
      return Promise.resolve({ handle, started });
    },
  };
}
