import {
  createCoreWorkspaceGuardedHandlers,
  type CoreWorkspaceGuardedHandlers,
} from '@canopy/core-runtime/node/workspace/guarded-commands';
import type { DesktopWorkspaceGuardedHost } from '../lib/workspace-guarded-host';
import { unservedWorkspaceCommand } from './core-workspace-metadata-adapter';

let loadingHost: Promise<DesktopWorkspaceGuardedHost> | undefined;
function loadHost(): Promise<DesktopWorkspaceGuardedHost> {
  loadingHost ??= import('../lib/workspace-guarded-host').then(
    (module) => module.desktopWorkspaceGuardedHost,
  );
  return loadingHost;
}

const desktopWorkspaceGuardedHost: DesktopWorkspaceGuardedHost = {
  updatePlugins: async (input, call) =>
    (await loadHost()).updatePlugins(input, call),
  updateCoworkSettings: async (input, call) =>
    (await loadHost()).updateCoworkSettings(input, call),
  updateWorktree: async (input, call) =>
    (await loadHost()).updateWorktree(input, call),
  reorderWorktree: async (input, call) =>
    (await loadHost()).reorderWorktree(input, call),
};

export type DesktopWorkspaceGuardedHandlers = Omit<
  CoreWorkspaceGuardedHandlers,
  | 'core.workspace.hooks.update'
  | 'core.workspace.retention.update'
  | 'core.worktree.hooks.setPaused'
>;

export function createCoreWorkspaceGuardedAdapter(
  host: DesktopWorkspaceGuardedHost = desktopWorkspaceGuardedHost,
): { instructions: DesktopWorkspaceGuardedHandlers } {
  const handlers = createCoreWorkspaceGuardedHandlers({
    ...host,
    updateHooks: unservedWorkspaceCommand,
    updateRetention: unservedWorkspaceCommand,
    setWorktreeHooksPaused: unservedWorkspaceCommand,
  });
  return {
    instructions: {
      'core.workspace.plugins.update':
        handlers['core.workspace.plugins.update'],
      'core.workspace.cowork.update': handlers['core.workspace.cowork.update'],
      'core.worktree.update': handlers['core.worktree.update'],
      'core.worktree.reorder': handlers['core.worktree.reorder'],
    },
  };
}
