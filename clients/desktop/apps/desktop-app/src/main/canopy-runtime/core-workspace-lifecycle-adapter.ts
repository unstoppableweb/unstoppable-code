import {
  createCoreWorkspaceLifecycleHandlers,
  type CoreWorkspaceLifecycleHandlers,
  type CoreWorkspaceLifecycleHost,
} from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { daemonWorkspaceImportHandler } from '../lib/daemon-workspace-import-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

// Loaded on the first lifecycle command, because the host modules import back
// into the runtime.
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

/**
 * The lifecycle commands (the W7b-3 creates; W7b-2a archive, delete and
 * restore) over the desktop's typed boundaries, reached only through the
 * dispatcher's grant check and the Q8 caller check.
 */
export function createCoreWorkspaceLifecycleAdapter(
  host: CoreWorkspaceLifecycleHost = desktopWorkspaceLifecycleHost,
): { instructions: CoreWorkspaceLifecycleHandlers } {
  const instructions = createCoreWorkspaceLifecycleHandlers(host, {
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  });
  return {
    // CAN-9912: non-projected core.workspace.import wire calls go to
    // core-daemon, which refuses them with this same handler; IPC projections
    // keep running their host callback in process.
    instructions: {
      ...instructions,
      'core.workspace.import': daemonWorkspaceImportHandler(
        instructions['core.workspace.import'],
        LOCAL_DESKTOP_AUTHORITY_ID,
      ),
    },
  };
}
