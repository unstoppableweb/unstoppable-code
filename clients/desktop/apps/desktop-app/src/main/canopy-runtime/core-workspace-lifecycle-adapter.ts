import {
  createCoreWorkspaceLifecycleHandlers,
  type CoreWorkspaceLifecycleHandlers,
  type CoreWorkspaceLifecycleHost,
} from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { daemonWorkspaceImportHandler } from '../lib/daemon-workspace-import-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

let loadingHost: Promise<CoreWorkspaceLifecycleHost> | undefined;
function loadHost(): Promise<CoreWorkspaceLifecycleHost> {
  loadingHost ??= import('../lib/workspace-lifecycle-host').then(
    (module) => module.desktopWorkspaceLifecycleHost,
  );
  return loadingHost;
}

const desktopWorkspaceLifecycleHost: CoreWorkspaceLifecycleHost = {
  createWorkspace: async (request, call) =>
    (await loadHost()).createWorkspace(request, call),
  importWorkspace: async (request, call) =>
    (await loadHost()).importWorkspace(request, call),
  createWorktree: async (request, call) =>
    (await loadHost()).createWorktree(request, call),
  archiveWorktree: async (input, call) =>
    (await loadHost()).archiveWorktree(input, call),
  deleteWorkspace: async (input, call) =>
    (await loadHost()).deleteWorkspace(input, call),
  deleteWorktree: async (input, call) =>
    (await loadHost()).deleteWorktree(input, call),
  restoreArchive: async (input, call) =>
    (await loadHost()).restoreArchive(input, call),
};

export function createCoreWorkspaceLifecycleAdapter(
  host: CoreWorkspaceLifecycleHost = desktopWorkspaceLifecycleHost,
): { instructions: CoreWorkspaceLifecycleHandlers } {
  const instructions = createCoreWorkspaceLifecycleHandlers(host, {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  });
  return {
    instructions: {
      ...instructions,
      'core.workspace.import': daemonWorkspaceImportHandler(
        instructions['core.workspace.import'],
        LOCAL_DESKTOP_AUTHORITY_ID,
      ),
    },
  };
}
