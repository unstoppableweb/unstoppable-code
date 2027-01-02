import {
  CanopyOperationError,
  REMOTE_HIDDEN_ERROR_DETAIL_KEYS,
  withoutErrorDetails,
} from '@canopy/core-runtime/runtime/errors';
import { filesystemScopeError } from '@canopy/core-runtime/node';
import {
  searchGlobsWithinBounds,
  UPDATE_GRANTS,
  UPDATE_INSTRUCTION_DEFINITIONS,
  UPDATE_QUERY_DEFINITIONS,
  UPDATE_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_GRANTS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  REMOTE_BROWSER_CORE_OPERATIONS,
  REMOTE_CORE_OPERATIONS,
  type CoreCallResult,
} from '../remote-protocol';

type RemoteCoreDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction' | 'openStream'
> &
  Partial<Pick<DesktopCanopyDispatcher, 'releaseSearchWalks'>>;

export interface RemoteCoreCallContext {
  kind: DeviceKind;
  deadlineAt?: string;
  signal?: AbortSignal;
}

export type RemoteCoreSubscription =
  | { ok: true; close: () => void }
  | Extract<CoreCallResult, { ok: false }>;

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
  attach?(controllerDeviceId: string): void;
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
    const { kind, message, code, details, retry } = withoutErrorDetails(
      error.payload,
      REMOTE_HIDDEN_ERROR_DETAIL_KEYS,
    );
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

function staleRevision(
  operation: 'roots' | 'directory' | 'search' | 'link',
): Extract<CoreCallResult, { ok: false }> {
  return asFailure(filesystemScopeError(operation, 'revisionConflict'));
}

function servedOperations(kind: DeviceKind): Readonly<Record<string, number>> {
  if (kind === 'desktop') return REMOTE_CORE_OPERATIONS;
  if (kind === 'browser') return REMOTE_BROWSER_CORE_OPERATIONS;
  return {};
}

function served(kind: DeviceKind, operation: string, version: number): boolean {
  return Object.entries(servedOperations(kind)).some(
    ([name, servedVersion]) => name === operation && servedVersion === version,
  );
}

const REMOTE_DEVICE_GRANTS = [UPDATE_GRANTS.read, UPDATE_GRANTS.write];
const REMOTE_BROWSER_GRANTS = [WORKER_FILESYSTEM_GRANTS.read];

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
  peekDispatcher: () => RemoteCoreDispatcher | null = resolveDispatcher,
): RemoteCoreAccess {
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
      if (!served(context.kind, operation, version)) {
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
      switch (operation) {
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
        !served('desktop', operation, version) ||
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
