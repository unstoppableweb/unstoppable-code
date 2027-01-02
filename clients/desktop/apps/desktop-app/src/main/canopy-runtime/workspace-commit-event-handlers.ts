import type { W5CaptureRequest } from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import {
  IPC_CHANNELS,
  type WorkspaceWorktreesUpdatedEvent,
} from '@canopy/desktop-shared/types';
import { runWithW5Caller } from '@canopy/desktop-shared/node/work-counters';
import { sendToAllWindows } from '../lib/window-send';
import { reconcileExternalWorktreeSnapshot } from '../lib/worktree-registry-reconciliation';
import { readWorktreesFileContent } from '../lib/worktrees-file-watcher';
import { W5AuthorityUnreachableError } from '../lib/w5-file-store';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { refreshWorkspaceRegistries } from '../lib/sidebar-items';
import { readWorkspaceWorktreesUnlocked } from '../lib/workspace-persistence';
import { reconcileManifestPluginDefaults } from '../lib/workspace-plugin-defaults';
import { listRegisteredWorkspaceIds } from '../lib/workspace-registry';
import {
  publishWorktreeLifecycleChange,
  publishWorktreeListWrite,
} from '../lib/worktree-lifecycle-signals';
import type { WorkspaceCommitEventHandlers } from './workspace-commit-events';
import {
  readThroughDesktopW5Cache,
  W5_DISCOVER_REQUEST,
  w5WorkspaceFileRequest,
} from './w5-read-cache-server';

function serveW5eRead<T>(
  request: W5CaptureRequest,
  read: () => Promise<T>,
): Promise<T> {
  return runWithW5Caller('background:w5e-handlers', () =>
    readThroughDesktopW5Cache(request, read),
  );
}

export class ManifestPluginDefaultsUndecidedError extends Error {
  constructor(readonly workspaceId: string) {
    super('The manifest plugin defaults were not reconciled.');
    this.name = 'ManifestPluginDefaultsUndecidedError';
  }
}

export function createDesktopWorkspaceCommitEventHandlers(): WorkspaceCommitEventHandlers {
  const requireReachable = (): void => {
    if (getElectronDaemonHealth().isLatched())
      throw new W5AuthorityUnreachableError('refused', 'held');
  };
  return {
    scheduleDesktopStructureChanged: (): void =>
      scheduleDesktopStructureChanged('structural.w5-commit-event'),
    refreshWorkspaceRegistries: async () => {
      requireReachable();
      await serveW5eRead(W5_DISCOVER_REQUEST, refreshWorkspaceRegistries);
    },
    reconcileManifestPluginDefaults: async (workspaceId) => {
      requireReachable();
      if (!(await reconcileManifestPluginDefaults(workspaceId, false)))
        throw new ManifestPluginDefaultsUndecidedError(workspaceId);
    },
    listWorkspaceIds: listRegisteredWorkspaceIds,
    readWorktreeList: async (workspaceId) => {
      requireReachable();
      return serveW5eRead(
        w5WorkspaceFileRequest('worktrees', workspaceId),
        () => readWorkspaceWorktreesUnlocked(workspaceId),
      );
    },
    readWorktreeListContent: readWorktreesFileContent,
    publishWorktreeListWrite: (previous, next) =>
      publishWorktreeListWrite(previous, next),
    publishWorktreeMembershipChange: () =>
      publishWorktreeLifecycleChange('worktree-list-membership'),
    handleExternalWorktreeList: (workspaceId, read) => {
      if (read.authority === 'ok')
        reconcileExternalWorktreeSnapshot(workspaceId, read.worktrees);
      sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, {
        workspaceId,
      } satisfies WorkspaceWorktreesUpdatedEvent);
    },
  };
}
