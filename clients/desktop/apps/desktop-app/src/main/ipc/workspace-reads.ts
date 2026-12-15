import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  SidebarItem,
  WorkspaceConfigFile,
} from '@canopy/desktop-shared/types';
import {
  getActiveDesktopRuntimeIfAccepting,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

/**
 * Dispatcher surface accepted by IPC workspace read helpers. Narrow IPC
 * handler dispatcher types (e.g. `WorkerCodeGraphDispatcher`,
 * `WorkerGitDispatcher`, `FilePreviewDispatcher`) satisfy `query` while
 * runtime-injected `DesktopCanopyDispatcher` instances also supply the legacy
 * workspace projection methods.
 */
export type WorkspaceReadIpcDispatcher = {
  readonly query: (...args: never[]) => unknown;
} & Partial<
  Pick<
    DesktopCanopyDispatcher,
    'queryWorkspaceListForLegacyIpc' | 'queryWorkspaceGetForLegacyIpc'
  >
>;

/** Optional runtime dispatcher and caller context for IPC workspace reads. */
export interface WorkspaceReadIpcOptions {
  dispatcher?: WorkspaceReadIpcDispatcher;
  caller?: CanopyCallerDescriptor;
}

function hasWorkspaceListRead(
  dispatcher: WorkspaceReadIpcDispatcher | undefined,
): dispatcher is WorkspaceReadIpcDispatcher &
  Pick<DesktopCanopyDispatcher, 'queryWorkspaceListForLegacyIpc'> {
  return typeof dispatcher?.queryWorkspaceListForLegacyIpc === 'function';
}

function hasWorkspaceGetRead(
  dispatcher: WorkspaceReadIpcDispatcher | undefined,
): dispatcher is WorkspaceReadIpcDispatcher &
  Pick<DesktopCanopyDispatcher, 'queryWorkspaceGetForLegacyIpc'> {
  return typeof dispatcher?.queryWorkspaceGetForLegacyIpc === 'function';
}

function workspaceReadCaller(
  instanceId: string,
  caller?: CanopyCallerDescriptor,
): CanopyCallerDescriptor {
  if (caller) {
    return {
      ...caller,
      grants: ['core.workspace.read'],
    };
  }
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: instanceId,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
}

function rethrowLegacyWorkspaceError(error: unknown): never {
  if (
    error instanceof CanopyOperationError &&
    error.runtimeCause instanceof Error
  ) {
    throw error.runtimeCause;
  }
  throw error;
}

/** True when `core.workspace.get` refused the read because the workspace is absent. */
export function isWorkspaceNotFoundError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'not_found'
  );
}

/**
 * Read sidebar workspace items through `core.workspace.list` on the desktop
 * runtime dispatcher, wrapping the legacy `SidebarItem[]` projection.
 *
 * `queryWorkspaceListForLegacyIpc` runs inside a legacy projection context,
 * where `readWorkspaceListInDaemon` always answers in process on every host
 * (even though canonical `core.workspace.list` routes to core-daemon via W5 on
 * macOS, Linux, and Windows).
 */
export async function readSidebarItemsForIpc(
  instanceId: string,
  options?: WorkspaceReadIpcOptions,
): Promise<SidebarItem[]> {
  const dispatcher = hasWorkspaceListRead(options?.dispatcher)
    ? options.dispatcher
    : getActiveDesktopRuntimeIfAccepting();
  if (dispatcher === null) throw canopyUnavailableError();
  try {
    const { legacyResult } = await dispatcher.queryWorkspaceListForLegacyIpc(
      {},
      { caller: workspaceReadCaller(instanceId, options?.caller) },
    );
    return legacyResult.items;
  } catch (error) {
    rethrowLegacyWorkspaceError(error);
  }
}

/**
 * Read one workspace configuration through `core.workspace.get` on the desktop
 * runtime dispatcher, wrapping the legacy `WorkspaceConfigFile` projection.
 *
 * `queryWorkspaceGetForLegacyIpc` runs inside a legacy projection context,
 * where `readWorkspaceGetInDaemon` always answers in process on every host
 * (even though canonical `core.workspace.get` routes to core-daemon via W5 on
 * macOS, Linux, and Windows).
 */
export async function readWorkspaceConfigForIpc(
  workspaceId: string,
  instanceId: string,
  options?: WorkspaceReadIpcOptions,
): Promise<WorkspaceConfigFile> {
  const dispatcher = hasWorkspaceGetRead(options?.dispatcher)
    ? options.dispatcher
    : getActiveDesktopRuntimeIfAccepting();
  if (dispatcher === null) throw canopyUnavailableError();
  try {
    const { legacyResult } = await dispatcher.queryWorkspaceGetForLegacyIpc(
      { workspaceId },
      { caller: workspaceReadCaller(instanceId, options?.caller) },
    );
    return legacyResult;
  } catch (error) {
    rethrowLegacyWorkspaceError(error);
  }
}
