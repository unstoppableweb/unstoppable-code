import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  type AppAdvisorClaudeMdLoadResponse,
  type AppAdvisorClaudeMdSaveRequest,
  type AppAdvisorClaudeMdSaveResponse,
  type AppAdvisorSettingsSaveRequest,
  type AppAdvisorWorkspaceSettingsFile,
} from '@canopy/desktop-shared/types';
import {
  MAX_ARCHIVE_RETENTION_DAYS,
  appAdvisorPurgeRetentionDays,
} from '@canopy/desktop-shared/lib/archive-retention';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { readChatArchivesFile, removeChatArchive } from './chat-archives';
import { listWorkEntryIds } from './cowork-work-entries';
import {
  loadAppAdvisorInstructionsInDaemon,
  readAppAdvisorSettingsInDaemon,
  saveAppAdvisorInstructionsInDaemon,
  saveAppAdvisorSettingsInDaemon,
  scaffoldAppAdvisorHomeInDaemon,
} from './daemon-app-advisor-route';
import { isRecord } from './type-guards';

const DEFAULT_SETTINGS: AppAdvisorWorkspaceSettingsFile = {
  version: 1,
  archiveRetentionDays: null,
  autoArchiveDays: null,
};

/** Also normalizes a custom Bot's retention fields (`bots/bot-settings.ts`). */
export function normalizeSettings(
  value: unknown,
): AppAdvisorWorkspaceSettingsFile {
  if (!isRecord(value) || value.version !== 1) {
    return { ...DEFAULT_SETTINGS };
  }
  const description =
    typeof value.description === 'string' ? value.description : undefined;
  const archiveRetentionDays =
    value.archiveRetentionDays === null ||
    (typeof value.archiveRetentionDays === 'number' &&
      Number.isInteger(value.archiveRetentionDays) &&
      value.archiveRetentionDays >= 0 &&
      value.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
      ? value.archiveRetentionDays
      : null;
  const autoArchiveDays =
    value.autoArchiveDays === null ||
    (typeof value.autoArchiveDays === 'number' &&
      Number.isInteger(value.autoArchiveDays) &&
      value.autoArchiveDays >= 1 &&
      value.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS)
      ? value.autoArchiveDays
      : null;
  return {
    version: 1,
    ...(description !== undefined ? { description } : {}),
    archiveRetentionDays,
    autoArchiveDays,
  };
}

export async function ensureAppAdvisorHomeScaffold(): Promise<void> {
  await scaffoldAppAdvisorHomeInDaemon();
}

export async function readAppAdvisorWorkspaceSettings(): Promise<AppAdvisorWorkspaceSettingsFile> {
  return readAppAdvisorSettingsInDaemon();
}

export interface SaveAppAdvisorWorkspaceSettingsOptions {
  /**
   * Optional `core.config` revision guard checked atomically under the
   * daemon's settings lock before anything is written (CAN-6004, CAN-9910).
   */
  readonly expectedConfigRevision?: number;
  /** Optional caller-supplied idempotency key (e.g. from `core.config.update`). */
  readonly idempotencyKey?: string;
}

/**
 * Saves Orchestrator workspace settings through core-daemon (the sole reader
 * and writer of `app_advisor_settings`) while holding main's archived-workspace
 * lock so auto-archive and container retention sweeps cannot race the update.
 */
export async function saveAppAdvisorWorkspaceSettings(
  request: AppAdvisorSettingsSaveRequest,
  options?: SaveAppAdvisorWorkspaceSettingsOptions,
): Promise<AppAdvisorWorkspaceSettingsFile> {
  return withArchivedWorkspaceOperationLock(APP_ADVISOR_PROJECT_ID, () =>
    saveAppAdvisorSettingsInDaemon(
      request,
      options?.expectedConfigRevision,
      options?.idempotencyKey,
    ),
  );
}

export async function readAppAdvisorClaudeMd(): Promise<AppAdvisorClaudeMdLoadResponse> {
  return loadAppAdvisorInstructionsInDaemon();
}

export async function saveAppAdvisorClaudeMd(
  request: AppAdvisorClaudeMdSaveRequest,
): Promise<AppAdvisorClaudeMdSaveResponse> {
  return saveAppAdvisorInstructionsInDaemon(request);
}

export async function applyAppAdvisorArchiveRetention(): Promise<void> {
  const settings = await readAppAdvisorWorkspaceSettings();
  const retentionDays = appAdvisorPurgeRetentionDays(
    settings.archiveRetentionDays,
  );
  if (retentionDays === null) {
    return;
  }

  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entryIds = new Set([
    ...(await listWorkEntryIds(APP_ADVISOR_PROJECT_ID)),
    APP_ADVISOR_WORKTREE_ID,
  ]);
  for (const entryId of Array.from(entryIds)) {
    const archives = await readChatArchivesFile(
      APP_ADVISOR_PROJECT_ID,
      entryId,
    );
    const expired = archives.archived.filter(
      (entry) => new Date(entry.archivedAt).getTime() < cutoff,
    );
    for (const entry of expired) {
      await removeChatArchive(APP_ADVISOR_PROJECT_ID, entryId, entry.tab.id);
    }
  }
}

export async function loadAppAdvisorWorkspaceSettings(): Promise<AppAdvisorWorkspaceSettingsFile> {
  await applyAppAdvisorArchiveRetention();
  return readAppAdvisorWorkspaceSettings();
}

export async function initializeAppAdvisorWorkspace(): Promise<void> {
  await ensureAppAdvisorHomeScaffold();
  await applyAppAdvisorArchiveRetention();
}
