import {
  createCoreWorkspaceMetadataHandlers,
  type CoreWorkspaceMetadataHandlers,
} from '@canopy/core-runtime/node/workspace/metadata-commands';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { DesktopWorkspaceMetadataHost } from '../lib/workspace-metadata-host';

let loadingHost: Promise<DesktopWorkspaceMetadataHost> | undefined;
function loadHost(): Promise<DesktopWorkspaceMetadataHost> {
  loadingHost ??= import('../lib/workspace-metadata-host').then(
    (module) => module.desktopWorkspaceMetadataHost,
  );
  return loadingHost;
}

const desktopWorkspaceMetadataHost: DesktopWorkspaceMetadataHost = {
  updatePlanDetection: async (input, call) =>
    (await loadHost()).updatePlanDetection(input, call),
  updatePrivateMemory: async (input, call) =>
    (await loadHost()).updatePrivateMemory(input, call),
  addRepository: async (input, call) =>
    (await loadHost()).addRepository(input, call),
  removeRepository: async (input, call) =>
    (await loadHost()).removeRepository(input, call),
};

export function unservedWorkspaceCommand(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This command is unavailable on this host.',
    retry: { kind: 'never' },
  });
}

export type DesktopWorkspaceMetadataHandlers = Omit<
  CoreWorkspaceMetadataHandlers,
  | 'core.workspace.update'
  | 'core.workspace.reorder'
  | 'core.workspace.scripts.update'
>;

export function createCoreWorkspaceMetadataAdapter(
  host: DesktopWorkspaceMetadataHost = desktopWorkspaceMetadataHost,
): { instructions: DesktopWorkspaceMetadataHandlers } {
  const handlers = createCoreWorkspaceMetadataHandlers({
    ...host,
    update: unservedWorkspaceCommand,
    reorder: unservedWorkspaceCommand,
    updateScripts: unservedWorkspaceCommand,
  });
  return {
    instructions: {
      'core.workspace.planDetection.update':
        handlers['core.workspace.planDetection.update'],
      'core.workspace.privateMemory.update':
        handlers['core.workspace.privateMemory.update'],
      'core.workspace.repository.add':
        handlers['core.workspace.repository.add'],
      'core.workspace.repository.remove':
        handlers['core.workspace.repository.remove'],
    },
  };
}
