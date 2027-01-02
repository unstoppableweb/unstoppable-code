import type { SharedMultiRepoCoordinator } from '@canopy/core-runtime/node/workspace/org-shared-multi-repo';
import {
  getDaemonSharedMultiRepoCreation,
  listDaemonSharedMultiRepoCreations,
} from '../lib/daemon-shared-multi-repo-creations-route';
import {
  prepareSharedMultiRepoInDaemon,
  requireSharedMultiRepoCaller,
} from './electron-daemon-shared-multi-repo-access';
import {
  createSharedMultiRepoInDaemon,
  resumeSharedMultiRepoInDaemon,
} from './electron-daemon-shared-multi-repo-create-access';

export const sharedMultiRepoClient: SharedMultiRepoCoordinator = {
  prepare: (caller, params) => {
    requireSharedMultiRepoCaller(caller);
    return prepareSharedMultiRepoInDaemon(params);
  },
  create: (caller, params) => createSharedMultiRepoInDaemon(caller, params),
  getCreation: (caller, creationKey) =>
    getDaemonSharedMultiRepoCreation(caller, { creationKey }),
  listCreations: (caller, limit) =>
    listDaemonSharedMultiRepoCreations(caller, { limit }),
  resumePending: (caller) => {
    requireSharedMultiRepoCaller(caller);
    return resumeSharedMultiRepoInDaemon();
  },
};
