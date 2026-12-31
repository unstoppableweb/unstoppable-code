import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { SharedMultiRepoCreationStatus } from '@canopy/protocol/org-projects';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  queryDaemonSharedMultiRepoGetCreation,
  queryDaemonSharedMultiRepoListCreations,
} from '../canopy-runtime/electron-daemon-shared-multi-repo-creations-access';

function assertDesktopOrPairedCaller(caller: CanopyCallerDescriptor): void {
  if (
    caller.authorityId !== 'local-desktop' ||
    caller.principalId !== 'local-desktop-user' ||
    (caller.interfaceKind !== 'desktop' && caller.interfaceKind !== 'portal')
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.workspace.sharedMultiRepo.accessBlocked',
      message: 'A local or paired desktop session is required',
      retry: { kind: 'never' },
    });
  }
  if (
    caller.interfaceKind === 'portal' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  ) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      code: 'core.workspace.sharedMultiRepo.accessBlocked',
      message: 'A paired session is required',
      retry: { kind: 'never' },
    });
  }
}

/**
 * Desktop route entry point for `org-projects:shared-multi-repo-get-creation`
 * (CAN-9912), wired from `apps/desktop-app/src/main/ipc/org-shared-multi-repo.ts`.
 */
export async function getDaemonSharedMultiRepoCreation(
  caller: CanopyCallerDescriptor,
  params: { readonly creationKey: string },
  query: (
    creationKey: string,
  ) => Promise<SharedMultiRepoCreationStatus | null> = queryDaemonSharedMultiRepoGetCreation,
): Promise<SharedMultiRepoCreationStatus | null> {
  assertDesktopOrPairedCaller(caller);
  return query(params.creationKey);
}

/**
 * Desktop route entry point for `org-projects:shared-multi-repo-list-creations`
 * (CAN-9912), wired from `apps/desktop-app/src/main/ipc/org-shared-multi-repo.ts`.
 */
export async function listDaemonSharedMultiRepoCreations(
  caller: CanopyCallerDescriptor,
  params: { readonly limit?: number },
  query: (
    limit?: number,
  ) => Promise<
    SharedMultiRepoCreationStatus[]
  > = queryDaemonSharedMultiRepoListCreations,
): Promise<SharedMultiRepoCreationStatus[]> {
  assertDesktopOrPairedCaller(caller);
  return query(params.limit);
}
