/**
 * Per-worktree panel-layout persistence facade (CAN-9905).
 *
 * Routes all worktree `panel-layout.json` reads, writes, and deletes
 * exclusively to `core-daemon` (`core.panelLayout.worktree.*`) with zero local
 * file I/O or fallback writers in Electron main.
 *
 * `flushAllSync` remains exported for the shutdown hook in `main/index.ts`;
 * because saves dispatch directly to `core-daemon` without a local main-process
 * debounce timer, there are no local pending writes left to flush at quit.
 */
import type { SerializablePanelLayoutFile } from '@canopy/protocol/panels';
import {
  cancelPendingWorktreePanelLayoutWrites,
  cleanupWorktreePanelLayoutInDaemon,
  deleteWorktreePanelLayoutInDaemon,
  loadWorktreePanelLayoutInDaemon,
  loadWorktreePanelLayoutWithStateInDaemon,
  saveWorktreePanelLayoutInDaemon,
  settleDaemonPanelLayoutSaves,
  type DaemonWorktreePanelLayoutRead,
} from './daemon-panel-layout-route';

export class PanelLayoutPersistenceStore {
  /**
   * Loads raw parsed layout JSON for a worktree from `core-daemon`, or `null`
   * when absent or invalid JSON. Validation happens in the renderer after its
   * legacy Browser placeholder migration.
   */
  public loadWorktreeLayout(
    projectId: string,
    worktreeId: string,
  ): Promise<unknown> {
    return loadWorktreePanelLayoutInDaemon(projectId, worktreeId);
  }

  /**
   * Loads raw parsed layout JSON together with its confirmed `fileState`
   * (`'absent'`, `'present'`, or `'corrupt'`) so callers such as Cowork reuse
   * can distinguish confirmed absence from corrupt/unverifiable on-disk data.
   */
  public loadWorktreeLayoutWithState(
    projectId: string,
    worktreeId: string,
  ): Promise<DaemonWorktreePanelLayoutRead> {
    return loadWorktreePanelLayoutWithStateInDaemon(projectId, worktreeId);
  }

  /**
   * Validates and persists a worktree's layout through `core-daemon`. Fails
   * closed without a local fallback writer.
   */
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

  /** Removes the persisted layout file through `core-daemon`. */
  public deleteWorktreeLayout(
    projectId: string,
    worktreeId: string,
  ): Promise<void> {
    return deleteWorktreePanelLayoutInDaemon(projectId, worktreeId);
  }

  /**
   * Removes a deleted worktree's persisted layout file through `core-daemon`
   * under an active `dataCleanup` hold using its captured `storageKey`.
   */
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

  /**
   * Cancels any pre-RPC queued saves for a worktree whose data directory is
   * about to be removed.
   */
  public cancelPendingWrite(projectId: string, worktreeId: string): void {
    cancelPendingWorktreePanelLayoutWrites(projectId, worktreeId);
  }

  /**
   * Bounded drain of accepted panel-layout saves in flight before daemon
   * sessions dispose at quit.
   */
  public drainPendingSaves(timeoutMs?: number): Promise<void> {
    return settleDaemonPanelLayoutSaves(timeoutMs);
  }

  /**
   * Legacy synchronous shutdown hook retained for call-site compatibility.
   * Quit uses `drainPendingSaves()` after flushing live renderer snapshots.
   */
  public flushAllSync(): void {
    // Intentionally empty: core-daemon owns panel-layout.json directly.
  }
}

export const panelLayoutPersistenceStore = new PanelLayoutPersistenceStore();
