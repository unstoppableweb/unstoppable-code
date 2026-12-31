import type { SerializablePanelLayoutFile } from '@canopy/protocol/panels';
import {
  cancelPendingWorktreePanelLayoutWrites,
  cleanupWorktreePanelLayoutInDaemon,
  loadWorktreePanelLayoutInDaemon,
  loadWorktreePanelLayoutWithStateInDaemon,
  saveWorktreePanelLayoutInDaemon,
  settleDaemonPanelLayoutSaves,
  type DaemonWorktreePanelLayoutRead,
} from './daemon-panel-layout-route';

export class PanelLayoutPersistenceStore {
  public loadWorktreeLayout(
    projectId: string,
    worktreeId: string,
  ): Promise<unknown> {
    return loadWorktreePanelLayoutInDaemon(projectId, worktreeId);
  }

  public loadWorktreeLayoutWithState(
    projectId: string,
    worktreeId: string,
  ): Promise<DaemonWorktreePanelLayoutRead> {
    return loadWorktreePanelLayoutWithStateInDaemon(projectId, worktreeId);
  }

  public async saveWorktreeLayout(
    projectId: string,
    worktreeId: string,
    layout: SerializablePanelLayoutFile,
    hasUserChanges = true,
  ): Promise<void> {
    await saveWorktreePanelLayoutInDaemon(
      projectId,
      worktreeId,
      layout,
      hasUserChanges,
    );
  }

  public cleanupWorktreeLayout(
    projectId: string,
    worktreeId: string,
    storageKey: string,
  ): Promise<void> {
    return cleanupWorktreePanelLayoutInDaemon(
      projectId,
      worktreeId,
      storageKey,
    );
  }

  public cancelPendingWrite(projectId: string, worktreeId: string): void {
    cancelPendingWorktreePanelLayoutWrites(projectId, worktreeId);
  }

  public drainPendingSaves(timeoutMs?: number): Promise<void> {
    return settleDaemonPanelLayoutSaves(timeoutMs);
  }

  public flushAllSync(): void {}
}

export const panelLayoutPersistenceStore = new PanelLayoutPersistenceStore();
