import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { app } from 'electron';
import {
  captureNewWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  isKeyedSiblingOf,
  restoreCheckedWorktreeStores,
  worktreeStorePath,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import { browserTaskScopeTuple } from '@canopy/protocol/browser-profiles';
import { legacyBrowserPartition } from '@canopy/desktop-shared/node/browser-profiles/owners';
import { getDataDir, getWorktreeStoreRoots } from './paths';
import { validateId } from './validation';
import { isErrnoException } from './type-guards';

/**
 * UUID-owned storage inventory (the new row never inherits a legacy storageKey):
 * - paths.getWorktreeDataDir: terminal/panel state, browser state/files, hook
 *   invocations, code graph, provider sessions and other per-worktree metadata.
 * - ChatStorageV2's constructor/migrate/importScope (chat-storage-v2.ts):
 *   chat-storage-v2/<key>/, its .staging-* siblings, and the authority manifest
 *   chat-storage-manifests/<key>.json (including interrupted sibling writes).
 * - paths.getWorkspaceChat{Tabs,Journal,Archives}FilePath: legacy snapshots,
 *   journals and archives; getChatStateBackupFilePath, getChatStateConflictFilePath
 *   and getChatJournalQuarantineFilePath add backup, conflict and quarantine
 *   siblings (.bak, .conflict-<timestamp>, .quarantine-<timestamp>).
 * - worktree-summary-persistence, cost-index/lifecycle, plan-persistence,
 *   detected-plan-persistence and split-pr-persistence use the matching helpers
 *   below; attachments use getWorktreeAttachmentsDir; script-log-store uses
 *   getWorkspaceScriptRunDir (getWorktreeScriptRunDir is the same code-workspace
 *   root). Hook logs are inside worktree-data, not another namespace.
 * - plugins/plugin-cleanup and paths.getChatSkillPluginDir own the global
 *   chat-plugins/<project>/<key>/ subtree.
 * - browser-profiles/repository.scopeKey/taskPath hashes browserTaskScopeTuple
 *   into browser-profiles/task-slots/<hash>.json; only a retired slot is clean,
 *   since ensureTask replaces it for a new createdAt. BrowserProfileService.nativePath
 *   and browser-profiles/owners.legacyBrowserPartition own the old UUID-named
 *   sessionData/Partitions directory. Modern native partitions are profile-ID
 *   and generation keyed, not worktree-UUID keyed.
 *
 * Non-path-keyed records are not storage a new row may silently adopt: browser
 * catalog/retirement records bind profile and task incarnation; the Ledger binds
 * createdAt and rebinds through restore intents; cost cursors and chat search are
 * global derived indexes. Watchers, usage-limit/queue records, plan-explore
 * registries, pipeline execution state and observability carry references,
 * rather than a live UUID-owned payload. W5's target-hashed lifecycle journals
 * and commit receipts are authority-owned recovery records guarded by createdAt,
 * not destination storage to adopt. Git snapshot refs (archived-container-git)
 * and turn-diff refs (git.buildTurnDiffRefPrefix) are repository records managed
 * by those lifecycles, not app-storage paths. Chat history is chat-ID keyed.
 * Checkouts are display-name keyed and retain their existing placement checks.
 * The source archived-container subtree is deliberately not a destination.
 */
function browserTaskSlotPath(workspaceId: string, uuid: string): string {
  const key = createHash('sha256')
    .update(
      browserTaskScopeTuple({
        kind: 'worktree',
        projectId: workspaceId,
        worktreeId: uuid,
      }),
    )
    .digest('hex');
  return join(getDataDir(), 'browser-profiles', 'task-slots', `${key}.json`);
}

async function isRetiredBrowserTaskSlot(path: string): Promise<boolean> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  return (
    typeof value === 'object' &&
    value !== null &&
    'lifecycle' in value &&
    value.lifecycle === 'retired'
  );
}

function restoredWorktreeStoragePaths(
  workspaceId: string,
  uuid: string,
): string[] {
  return runWithCapturedWorktreeKeys(
    captureNewWorktreeKeys(workspaceId, uuid, uuid),
    () => {
      // Retain the validation previously performed by getEntryCostDir.
      validateId(workspaceId, 'projectId');
      validateId(uuid, 'scopeId');
      const roots = getWorktreeStoreRoots(workspaceId);
      const legacyPartition = legacyBrowserPartition(workspaceId, uuid);
      return [
        ...restoreCheckedWorktreeStores().map((store) =>
          worktreeStorePath(store, roots, uuid),
        ),
        browserTaskSlotPath(workspaceId, uuid),
        join(
          app.getPath('sessionData'),
          'Partitions',
          legacyPartition.slice('persist:'.length).toLowerCase(),
        ),
      ];
    },
  );
}

/** A missing path is clean; uncertainty must never authorize storage adoption. */
export async function isRestoredWorktreeStorageClean(
  workspaceId: string,
  uuid: string,
): Promise<boolean> {
  try {
    const siblings = new Map<string, readonly string[]>();
    const slotPath = browserTaskSlotPath(workspaceId, uuid);
    for (const path of restoredWorktreeStoragePaths(workspaceId, uuid)) {
      let present = true;
      try {
        // Unlike access/stat, lstat also reserves a dangling symlink.
        const stats = await lstat(path);
        // The archive's own browser retirement leaves a retired slot, which
        // the restored incarnation (new createdAt) replaces, never adopts.
        if (
          path !== slotPath ||
          !stats.isFile() ||
          !(await isRetiredBrowserTaskSlot(path))
        )
          return false;
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'ENOENT') return false;
        present = false;
      }
      const parent = dirname(path);
      let entries = siblings.get(parent);
      if (entries === undefined) {
        try {
          entries = await readdir(parent);
        } catch (error) {
          if (!isErrnoException(error) || error.code !== 'ENOENT') return false;
          // A dangling parent must not turn its unknown contents into absence.
          try {
            await lstat(parent);
            return false;
          } catch (parentError) {
            if (!isErrnoException(parentError) || parentError.code !== 'ENOENT')
              return false;
          }
          entries = [];
        }
        siblings.set(parent, entries);
      }
      const name = basename(path);
      // Interrupted staging/atomic writes and legacy recovery sidecars retain
      // the full base name, sometimes prefixed by a dot. Never reclaim them.
      if (
        entries.some(
          (entry) =>
            (entry === name && !present) || isKeyedSiblingOf(entry, name),
        )
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}
