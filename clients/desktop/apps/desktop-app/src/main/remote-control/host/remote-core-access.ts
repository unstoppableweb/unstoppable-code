import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import { filesystemScopeError } from '@canopy/core-runtime/node';
import {
  CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS,
  CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS,
  CORE_SHARED_CONTAINER_QUERY_DEFINITIONS,
  PUBLICATION_GRANTS,
  searchGlobsWithinBounds,
  UPDATE_GRANTS,
  UPDATE_INSTRUCTION_DEFINITIONS,
  UPDATE_QUERY_DEFINITIONS,
  UPDATE_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_GRANTS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyGrantName,
} from '@canopy/protocol/canopy-core';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  REMOTE_BROWSER_CORE_OPERATIONS,
  REMOTE_CORE_OPERATIONS,
  REMOTE_DESKTOP_CORE_OPERATIONS,
  type CoreCallResult,
} from '../remote-protocol';

// A dispatcher without a search engine has no paused walks to release.
type RemoteCoreDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction' | 'openStream'
> &
  Partial<Pick<DesktopCanopyDispatcher, 'releaseSearchWalks'>>;

/** Who is calling, and when a gated call must stop (CAN-4182). */
export interface RemoteCoreCallContext {
  kind: DeviceKind;
  /** A one-window session, served the update operations only (CAN-7758). */
  oneWindow?: boolean;
  deadlineAt?: string;
  /** Aborted when the session closes for good: nobody can receive the result. */
  signal?: AbortSignal;
}

export type RemoteCoreSubscription =
  | { ok: true; close: () => void }
  | Extract<CoreCallResult, { ok: false }>;

/**
 * The core operations this computer serves to a paired computer over its
 * session, whatever protocol that computer speaks. Each call runs on the
 * desktop dispatcher as the controller's own `remote-device:<deviceId>`
 * principal, so `core.update` applies its limits for paired computers.
 */
export interface RemoteCoreAccess {
  readonly operations: Readonly<Record<string, number>>;
  call(
    controllerDeviceId: string,
    operation: string,
    version: number,
    params: unknown,
    context: RemoteCoreCallContext,
  ): Promise<CoreCallResult>;
  subscribe(
    controllerDeviceId: string,
    operation: string,
    version: number,
    params: unknown,
    onFrame: (frame: unknown) => void,
  ): Promise<RemoteCoreSubscription>;
  /** A session of the controller opened; paired with one `release`. */
  attach?(controllerDeviceId: string): void;
  /**
   * A session of the controller closed for good. When it was the
   * controller's last, what the controller left paused is dropped.
   */
  release?(controllerDeviceId: string): void;
}

function failure(
  kind: string,
  message: string,
  code?: string,
): Extract<CoreCallResult, { ok: false }> {
  return {
    ok: false,
    error: {
      kind,
      message,
      ...(code ? { code } : {}),
      retry: { kind: 'never' },
    },
  };
}

function asFailure(error: unknown): Extract<CoreCallResult, { ok: false }> {
  if (error instanceof CanopyOperationError) {
    const { kind, message, code, details, retry } = error.payload;
    return {
      ok: false,
      error: {
        kind,
        message,
        ...(code ? { code } : {}),
        ...(details === undefined ? {} : { details }),
        retry,
      },
    };
  }
  return failure('internal', 'The request could not be completed.');
}

function invalid(): Extract<CoreCallResult, { ok: false }> {
  return failure('invalid_argument', 'The request was not valid.');
}

/**
 * This host's direct reader issues no catalog revision (revisions come with
 * the daemon route), so any revision a browser sends is one it can't honor.
 */
function staleRevision(
  operation: 'roots' | 'directory' | 'search' | 'link',
): Extract<CoreCallResult, { ok: false }> {
  return asFailure(filesystemScopeError(operation, 'revisionConflict'));
}

/**
 * The operations each controller kind is served; every other kind, none. A
 * one-window session gets no shared-container operation: its window has no
 * shared-container surface on the one-window list.
 */
function servedOperations(
  kind: DeviceKind,
  oneWindow: boolean,
): Readonly<Record<string, number>> {
  if (kind === 'desktop')
    return oneWindow
      ? REMOTE_CORE_OPERATIONS
      : { ...REMOTE_CORE_OPERATIONS, ...REMOTE_DESKTOP_CORE_OPERATIONS };
  if (kind === 'browser') return REMOTE_BROWSER_CORE_OPERATIONS;
  return {};
}

/** Accepts only a listed operation at the version this computer serves. */
function served(
  kind: DeviceKind,
  oneWindow: boolean,
  operation: string,
  version: number,
): boolean {
  return Object.entries(servedOperations(kind, oneWindow)).some(
    ([name, servedVersion]) => name === operation && servedVersion === version,
  );
}

/**
 * Every grant a paired computer's `remote-device:<id>` principal holds on a
 * forwarded core call. A desktop controller holds the update grants; a
 * browser controller exactly the file tree read grant (CAN-8398 1a). Every
 * other family holds none until it is granted, family by family, and the
 * dispatcher checks them on every call and stream (CAN-4182).
 */
const REMOTE_DEVICE_GRANTS = [UPDATE_GRANTS.read, UPDATE_GRANTS.write];
const REMOTE_BROWSER_GRANTS = [WORKER_FILESYSTEM_GRANTS.read];

/**
 * A desktop controller's windows hold, per call, exactly the grants that
 * operation requires (CAN-8398 2a), as the bridge channels grant them: a read
 * never carries a write grant. This table, not the dispatcher's definitions,
 * decides what a paired computer holds.
 */
const REMOTE_DESKTOP_OPERATION_GRANTS: Readonly<
  Record<
    keyof typeof REMOTE_DESKTOP_CORE_OPERATIONS,
    readonly CanopyGrantName[]
  >
> = {
  'core.publication.preview.get': [
    PUBLICATION_GRANTS.read,
    'core.workspace.read',
  ],
  'core.publication.fileScope.update': [
    PUBLICATION_GRANTS.write,
    'core.workspace.write',
  ],
  'core.sharedContainer.acceptance.list': [PUBLICATION_GRANTS.read],
  'core.sharedContainer.forkProvenance.get': [
    PUBLICATION_GRANTS.read,
    'core.workspace.read',
  ],
};

function remoteCaller(
  controllerDeviceId: string,
  kind: DeviceKind,
): CanopyCallerDescriptor {
  return {
    principalId: `remote-device:${controllerDeviceId}`,
    clientInstanceId: `remote-session:${controllerDeviceId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [
      ...(kind === 'browser' ? REMOTE_BROWSER_GRANTS : REMOTE_DEVICE_GRANTS),
    ],
  };
}

export function createRemoteCoreAccess(
  resolveDispatcher: () => RemoteCoreDispatcher,
  // Cleanup runs during quit too, after the runtime may be gone: it must not
  // throw, and a runtime that is gone holds no walks.
  peekDispatcher: () => RemoteCoreDispatcher | null = resolveDispatcher,
): RemoteCoreAccess {
  // Live sessions per controller: walks are the controller's, not a session's.
  const sessions = new Map<string, number>();
  const run = async (
    action: () => Promise<unknown>,
  ): Promise<CoreCallResult> => {
    try {
      return { ok: true, result: await action() };
    } catch (error) {
      return asFailure(error);
    }
  };

  return {
    operations: REMOTE_CORE_OPERATIONS,
    attach: (controllerDeviceId): void => {
      sessions.set(
        controllerDeviceId,
        (sessions.get(controllerDeviceId) ?? 0) + 1,
      );
    },
    release: (controllerDeviceId): void => {
      const left = (sessions.get(controllerDeviceId) ?? 1) - 1;
      if (left > 0) {
        sessions.set(controllerDeviceId, left);
        return;
      }
      sessions.delete(controllerDeviceId);
      peekDispatcher()?.releaseSearchWalks?.(
        remoteCaller(controllerDeviceId, 'browser').principalId,
      );
    },
    call: (controllerDeviceId, operation, version, params, context) => {
      if (
        !served(context.kind, context.oneWindow === true, operation, version)
      ) {
        return Promise.resolve(
          failure(
            'capability_unavailable',
            `This computer does not serve ${operation} version ${version}.`,
          ),
        );
      }
      const dispatcher = resolveDispatcher();
      const caller = remoteCaller(controllerDeviceId, context.kind);
      const queryOptions = {
        caller,
        ...(context.deadlineAt !== undefined && {
          metadata: { deadlineAt: context.deadlineAt },
        }),
        ...(context.signal && { signal: context.signal }),
      };
      const desktopOptions = (
        served: keyof typeof REMOTE_DESKTOP_CORE_OPERATIONS,
      ): typeof queryOptions => ({
        ...queryOptions,
        caller: {
          ...caller,
          grants: [...REMOTE_DESKTOP_OPERATION_GRANTS[served]],
        },
      });
      switch (operation) {
        case 'core.publication.preview.get': {
          const parsed =
            CORE_PUBLICATION_SHARED_CONTAINER_QUERY_DEFINITIONS[
              operation
            ].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.query(operation, parsed.data, desktopOptions(operation)),
          );
        }
        case 'core.publication.fileScope.update': {
          const parsed =
            CORE_PUBLICATION_SHARED_CONTAINER_INSTRUCTION_DEFINITIONS[
              operation
            ].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          const options = desktopOptions(operation);
          return run(() =>
            dispatcher.instruction(operation, parsed.data, {
              ...options,
              // Each save is its own write, as on the bridge channel.
              metadata: {
                ...options.metadata,
                idempotencyKey: randomUUID(),
              },
            }),
          );
        }
        case 'core.sharedContainer.acceptance.list':
        case 'core.sharedContainer.forkProvenance.get': {
          const parsed =
            CORE_SHARED_CONTAINER_QUERY_DEFINITIONS[operation].params.safeParse(
              params,
            );
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.query(operation, parsed.data, desktopOptions(operation)),
          );
        }
        case 'worker.filesystem.roots.list': {
          const parsed =
            WORKER_FILESYSTEM_QUERY_DEFINITIONS[operation].params.safeParse(
              params,
            );
          if (!parsed.success) return Promise.resolve(invalid());
          if (parsed.data.catalogRevision !== undefined)
            return Promise.resolve(staleRevision('roots'));
          return run(() =>
            dispatcher.query(operation, parsed.data, queryOptions),
          );
        }
        case 'worker.filesystem.directory.list': {
          const parsed =
            WORKER_FILESYSTEM_QUERY_DEFINITIONS[operation].params.safeParse(
              params,
            );
          if (!parsed.success) return Promise.resolve(invalid());
          if (parsed.data.catalogRevision !== undefined)
            return Promise.resolve(staleRevision('directory'));
          return run(() =>
            dispatcher.query(operation, parsed.data, queryOptions),
          );
        }
        case 'worker.filesystem.search': {
          const parsed =
            WORKER_FILESYSTEM_QUERY_DEFINITIONS[operation].params.safeParse(
              params,
            );
          // Names only: no content or symbol search, no preview bytes. Include
          // and exclude patterns run synchronously in main, so only the
          // bounded search glob grammar passes (CAN-8946). The search handler
          // caps searches in flight.
          // shortcut: no hello field says a host serves patterns; an older
          // host refuses them as invalid_argument, like a malformed one, and
          // the browser falls back to a name-only search (CAN-4183). Add a
          // capability field if a caller ever has to tell the two apart.
          if (
            !parsed.success ||
            parsed.data.mode !== 'name' ||
            (parsed.data.maxBytesPerMatch ?? 0) > 0 ||
            !searchGlobsWithinBounds(parsed.data.include, parsed.data.exclude)
          )
            return Promise.resolve(invalid());
          if (parsed.data.catalogRevision !== undefined)
            return Promise.resolve(staleRevision('search'));
          const continuation = parsed.data.cursor !== undefined;
          return run(() =>
            dispatcher.query(operation, parsed.data, queryOptions),
          ).then((result) =>
            // A continuation spends its cursor as it starts, so one that ran
            // out of time can only start the search again.
            continuation &&
            !result.ok &&
            result.error.kind === 'deadline_exceeded'
              ? {
                  ok: false,
                  error: {
                    ...result.error,
                    message:
                      'The search took too long. Start the search again.',
                    retry: { kind: 'never' },
                  },
                }
              : result,
          );
        }
        case 'worker.filesystem.link.resolve': {
          const parsed =
            WORKER_FILESYSTEM_QUERY_DEFINITIONS[operation].params.safeParse(
              params,
            );
          // Transcript links only: a browser resolves agent link text and
          // has no markdown document to resolve against.
          if (
            !parsed.success ||
            parsed.data.mode !== 'transcript' ||
            parsed.data.base !== undefined
          )
            return Promise.resolve(invalid());
          if (parsed.data.catalogRevision !== undefined)
            return Promise.resolve(staleRevision('link'));
          return run(() =>
            dispatcher.query(operation, parsed.data, queryOptions),
          );
        }
        case 'core.update.status.get': {
          const parsed =
            UPDATE_QUERY_DEFINITIONS[operation].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.query(operation, parsed.data, { caller }),
          );
        }
        case 'core.update.check': {
          const parsed =
            UPDATE_INSTRUCTION_DEFINITIONS[operation].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.instruction(operation, parsed.data, {
              caller,
              // The deadline and trace context travel with the key.
              metadata: parsed.data._meta,
            }),
          );
        }
        case 'core.update.download': {
          const parsed =
            UPDATE_INSTRUCTION_DEFINITIONS[operation].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.instruction(operation, parsed.data, {
              caller,
              // The deadline and trace context travel with the key.
              metadata: parsed.data._meta,
            }),
          );
        }
        case 'core.update.apply': {
          const parsed =
            UPDATE_INSTRUCTION_DEFINITIONS[operation].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.instruction(operation, parsed.data, {
              caller,
              // The deadline and trace context travel with the key.
              metadata: parsed.data._meta,
            }),
          );
        }
        case 'core.update.apply.cancel': {
          const parsed =
            UPDATE_INSTRUCTION_DEFINITIONS[operation].params.safeParse(params);
          if (!parsed.success) return Promise.resolve(invalid());
          return run(() =>
            dispatcher.instruction(operation, parsed.data, { caller }),
          );
        }
        default:
          return Promise.resolve(
            failure(
              'invalid_argument',
              `${operation} is a stream; open it with core.subscribe.`,
            ),
          );
      }
    },
    subscribe: async (
      controllerDeviceId,
      operation,
      version,
      params,
      onFrame,
    ) => {
      if (
        !served('desktop', false, operation, version) ||
        operation !== 'core.update.events'
      ) {
        return failure(
          'capability_unavailable',
          `This computer does not stream ${operation} version ${version}.`,
        );
      }
      const parsed =
        UPDATE_STREAM_DEFINITIONS[operation].params.safeParse(params);
      if (!parsed.success) return invalid();
      try {
        const handle = await resolveDispatcher().openStream(
          operation,
          parsed.data,
          { caller: remoteCaller(controllerDeviceId, 'desktop'), onFrame },
        );
        return { ok: true, close: () => handle.close() };
      } catch (error) {
        return asFailure(error);
      }
    },
  };
}
