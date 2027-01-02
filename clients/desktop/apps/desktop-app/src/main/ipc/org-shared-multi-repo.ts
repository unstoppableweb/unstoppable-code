import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  SharedMultiRepoCreateCommandSchema,
  PrepareSharedMultiRepoParamsSchema,
  CORE_SHARED_MULTI_REPO_QUERIES,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { createSharedMultiRepoInDaemon } from '../canopy-runtime/electron-daemon-shared-multi-repo-create-access';
import {
  prepareSharedMultiRepoInDaemon,
  requireSharedMultiRepoCaller,
} from '../canopy-runtime/electron-daemon-shared-multi-repo-access';
import {
  getDaemonSharedMultiRepoCreation,
  listDaemonSharedMultiRepoCreations,
} from '../lib/daemon-shared-multi-repo-creations-route';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

export function registerSharedMultiRepoHandlers(runtime: {
  dispatcher?: Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler(
    IPC_CHANNELS.orgProjectsSharedMultiRepoPrepare,
    (event, request: unknown) => {
      const params = PrepareSharedMultiRepoParamsSchema.parse(request);
      requireSharedMultiRepoCaller(runtime.resolveCaller(event));
      return prepareSharedMultiRepoInDaemon(params);
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.orgProjectsSharedMultiRepoCreate,
    (event, request: unknown) =>
      createSharedMultiRepoInDaemon(
        runtime.resolveCaller(event),
        SharedMultiRepoCreateCommandSchema.parse(request),
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.orgProjectsSharedMultiRepoGetCreation,
    (event, request: unknown) =>
      getDaemonSharedMultiRepoCreation(
        {
          ...runtime.resolveCaller(event),
          grants: ['core.workspace.read'],
        },
        CORE_SHARED_MULTI_REPO_QUERIES[
          'core.workspace.sharedMultiRepo.getCreation'
        ].params.parse(request),
      ),
  );
  registerIpcHandler(
    IPC_CHANNELS.orgProjectsSharedMultiRepoListCreations,
    (event, request: unknown) =>
      listDaemonSharedMultiRepoCreations(
        {
          ...runtime.resolveCaller(event),
          grants: ['core.workspace.read'],
        },
        CORE_SHARED_MULTI_REPO_QUERIES[
          'core.workspace.sharedMultiRepo.listCreations'
        ].params.parse(request),
      ),
  );
}
