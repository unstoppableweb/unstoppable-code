import { readdir } from 'node:fs/promises';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_PROJECT_ID,
  type ArchivedContainerManifest,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  isArchivedContainerExpired,
  resolveArchiveRetentionDays,
} from '@canopy/desktop-shared/lib/archive-retention';
import {
  notifyLedgerContainerPurged,
  notifyLedgerContainerRestored,
  recordLedgerRestoreIntent,
} from '../ledger/lifecycle';
import {
  ledgerIncarnationRetiredByPurge,
  ledgerRestoreMappingOf,
} from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { readBotSettingsForArchive } from '../bots/bot-settings';
import { readAppAdvisorWorkspaceSettings } from './app-advisor-workspace';
import {
  listArchivedContainerManifests,
  purgeArchivedContainer,
  withArchivedWorkspaceOperationLock,
} from './archived-containers';
import { getWorkspacesRootDir } from './paths';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { readWorkspaceConfig } from './workspace-persistence';
import {
  reconcileArchivedGitRefsForWorkspace,
  recoverArchivedGitTeardownsForWorkspace,
} from './archived-container-git';
import {
  readWorkEntriesFileStrict,
  workEntryRegistryExists,
} from './cowork-work-entries';
import { readDestructiveRecoveryProtection } from './w5-destructive-recovery';

export { DEFAULT_ARCHIVE_RETENTION_DAYS };

const DAY_MS = 24 * 60 * 60 * 1_000;
const RETENTION_SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1_000;

export async function resolveContainerRetentionDays(
  projectId: string,
  options?: { readonly strictRead?: boolean },
): Promise<number> {
  validateId(projectId, 'projectId');
  const botId = botIdForProjectId(projectId);
  if (botId !== null) {
    const settings =
      botId === APP_ADVISOR_BOT_ID
        ? await readAppAdvisorWorkspaceSettings()
        : await readBotSettingsForArchive(botId, options);
    return resolveArchiveRetentionDays(
      'app-advisor',
      settings.archiveRetentionDays,
    );
  }
  const config = await readWorkspaceConfig(projectId);
  const surface: WorkspaceType = config.type;
  return resolveArchiveRetentionDays(
    surface,
    surface === 'cowork'
      ? config.cowork?.archiveRetentionDays
      : config.archiveRetentionDays,
  );
}

export function createArchivedContainerTiming(
  retentionDays: number,
  now = Date.now(),
): { archivedAt: string; expiresAt: string } {
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > MAX_ARCHIVE_RETENTION_DAYS
  ) {
    throw new Error(
      `Archive retention must be an integer from 1 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  }
  const archivedAt = new Date(now);
  const expiresAt = new Date(now + retentionDays * DAY_MS);
  if (
    !Number.isFinite(archivedAt.getTime()) ||
    !Number.isFinite(expiresAt.getTime())
  ) {
    throw new Error('Archive retention dates must be representable');
  }
  return {
    archivedAt: archivedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

async function listWorkspaceIds(): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(getWorkspacesRootDir(), { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return [APP_ADVISOR_PROJECT_ID];
    }
    throw error;
  }
  const ids = new Set<string>([APP_ADVISOR_PROJECT_ID]);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      validateId(entry.name, 'workspaceId');
      ids.add(entry.name);
    } catch {}
  }
  return Array.from(ids);
}

async function retryTemporaryWorkspaceCleanup(
  projectId: string,
): Promise<void> {
  if (isBotProjectId(projectId)) return;
  const { retryDeferredTemporaryWorkspaceDeletion } =
    await import('./worktree-service');
  await retryDeferredTemporaryWorkspaceDeletion(projectId).catch(() => null);
}

function notifyLedgerOfPurge(manifest: ArchivedContainerManifest): void {
  try {
    const retired = ledgerIncarnationRetiredByPurge(manifest);
    if (retired !== null) notifyLedgerContainerPurged(retired);
  } catch {}
}

async function secureLedgerRestoreMapping(
  manifest: ArchivedContainerManifest,
): Promise<boolean> {
  try {
    const mapping = ledgerRestoreMappingOf(manifest);
    if (mapping === null) return true;
    const recording = await recordLedgerRestoreIntent(
      mapping.archived,
      mapping.restored,
    );
    if (recording === 'not_durable') return false;
    notifyLedgerContainerRestored(mapping.archived, mapping.restored);
    return true;
  } catch {
    return false;
  }
}

const EXPIRED_PURGE_RETRY_COOLDOWN_MS = 60 * 60 * 1_000;

const failedExpiredPurges = new Map<string, number>();

function expiredPurgeKey(projectId: string, containerId: string): string {
  return `${projectId}/${containerId}`;
}

function isInExpiredPurgeCooldown(key: string, nowMs: number): boolean {
  const failedAtMs = failedExpiredPurges.get(key);
  if (failedAtMs === undefined) return false;
  const ageMs = nowMs - failedAtMs;
  return ageMs >= 0 && ageMs < EXPIRED_PURGE_RETRY_COOLDOWN_MS;
}

export function hasExpiredPurgeToAttempt(
  projectId: string,
  containerIds: readonly string[],
): boolean {
  const listed = new Set(
    containerIds.map((containerId) => expiredPurgeKey(projectId, containerId)),
  );
  const prefix = `${projectId}/`;
  for (const key of [...failedExpiredPurges.keys()]) {
    if (key.startsWith(prefix) && !listed.has(key)) {
      failedExpiredPurges.delete(key);
    }
  }
  const nowMs = Date.now();
  for (const key of listed) {
    if (!isInExpiredPurgeCooldown(key, nowMs)) return true;
  }
  return false;
}

export async function purgeExpiredArchivedContainersForWorkspace(
  projectId: string,
  now = Date.now(),
  options: { readonly skipRecentFailures?: boolean } = {},
): Promise<number> {
  validateId(projectId, 'projectId');
  const purged = await withArchivedWorkspaceOperationLock(
    projectId,
    async (): Promise<number> => {
      let count = 0;
      const recoveryProtection =
        await readDestructiveRecoveryProtection(projectId);
      let pendingWorkEntryGenerations: ReadonlyMap<string, string> | undefined;
      let pendingWorkEntryLookupFailed = false;
      let pendingWorkEntryLookupDone = false;
      const loadPendingWorkEntryGenerations = async (): Promise<void> => {
        if (pendingWorkEntryLookupDone) return;
        pendingWorkEntryLookupDone = true;
        try {
          if (await workEntryRegistryExists(projectId)) {
            const registry = await readWorkEntriesFileStrict(projectId);
            pendingWorkEntryGenerations = new Map(
              registry.entries.map((entry) => [entry.id, entry.createdAt]),
            );
          } else {
            pendingWorkEntryGenerations = new Map();
          }
        } catch {
          pendingWorkEntryLookupFailed = true;
        }
      };
      for (const manifest of await listArchivedContainerManifests(projectId)) {
        if (!isArchivedContainerExpired(manifest, now)) continue;
        const failureKey = expiredPurgeKey(projectId, manifest.id);
        if (
          options.skipRecentFailures === true &&
          isInExpiredPurgeCooldown(failureKey, Date.now())
        ) {
          continue;
        }
        if (recoveryProtection.protects(manifest.id)) {
          continue;
        }
        if (manifest.kind === 'work-entry' && !manifest.restoredTo) {
          await loadPendingWorkEntryGenerations();
          if (
            pendingWorkEntryLookupFailed ||
            pendingWorkEntryGenerations?.get(manifest.id) === manifest.createdAt
          ) {
            continue;
          }
        }
        if (!(await secureLedgerRestoreMapping(manifest))) continue;
        try {
          const removed = await purgeArchivedContainer(projectId, manifest.id);
          failedExpiredPurges.delete(failureKey);
          if (removed) {
            count += 1;
            notifyLedgerOfPurge(manifest);
          }
        } catch (error) {
          failedExpiredPurges.set(failureKey, Date.now());
          // eslint-disable-next-line no-console
          console.warn('Failed to purge expired archived container.', {
            projectId,
            containerId: manifest.id,
            error,
          });
        }
      }
      return count;
    },
  );
  if (purged > 0) await retryTemporaryWorkspaceCleanup(projectId);
  return purged;
}

async function listDeletedBotProjectIds(): Promise<string[]> {
  const [{ isBotsExperimentEnabled }, { getBotRegistryStore }] =
    await Promise.all([
      import('../bots/gate'),
      import('../bots/store-runtime'),
    ]);
  if (!isBotsExperimentEnabled()) return [];
  const store = getBotRegistryStore();
  await store.loadForRead();
  return store
    .snapshot()
    .filter((record) => record.kind === 'custom' && record.deletedAt !== null)
    .map((record) => projectIdForBotId(record.botId));
}

async function applyDeletedBotRetention(now: number): Promise<void> {
  let projectIds: string[];
  try {
    projectIds = await listDeletedBotProjectIds();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to list deleted Bots for retention.', error);
    return;
  }
  if (projectIds.length === 0) return;
  const { getBotDeletionService } = await import('../bots/deletion-host');
  for (const projectId of projectIds) {
    await withArchivedWorkspaceOperationLock(projectId, async () => {
      await purgeExpiredArchivedContainersForWorkspace(projectId, now).catch(
        () => 0,
      );
      await getBotDeletionService()
        .purgeIfDone(projectId)
        .catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('Failed to purge a deleted Bot.', { projectId, error });
        });
    });
  }
}

export async function applyArchivedContainerRetention(
  now = Date.now(),
): Promise<void> {
  await applyDeletedBotRetention(now);
  for (const projectId of await listWorkspaceIds()) {
    await recoverArchivedGitTeardownsForWorkspace(projectId).catch(
      () => undefined,
    );
    await withArchivedWorkspaceOperationLock(projectId, async () => {
      await purgeExpiredArchivedContainersForWorkspace(projectId, now).catch(
        () => 0,
      );
      await reconcileArchivedGitRefsForWorkspace(projectId).catch(
        (error: unknown) => {
          // eslint-disable-next-line no-console
          console.warn('Failed to reconcile archived Git refs.', {
            projectId,
            error,
          });
        },
      );
    });
  }
}

export function startArchivedContainerRetentionScheduler(): () => void {
  void applyArchivedContainerRetention().catch((error: unknown): void => {
    // eslint-disable-next-line no-console
    console.warn('Failed to apply archived-container retention.', error);
  });
  const timer = setInterval(() => {
    void applyArchivedContainerRetention().catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('Failed to apply archived-container retention.', error);
    });
  }, RETENTION_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return (): void => clearInterval(timer);
}
