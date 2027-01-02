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

export type WorkspaceReadIpcDispatcher = {
  readonly query: (...args: never[]) => unknown;
} & Partial<
  Pick<
    DesktopCanopyDispatcher,
    'queryWorkspaceListForLegacyIpc' | 'queryWorkspaceGetForLegacyIpc'
  >
>;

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

export function isWorkspaceNotFoundError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'not_found'
  );
}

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
