import {
  APP_ADVISOR_PROJECT_ID,
  type AppAdvisorClaudeMdLoadResponse,
  type AppAdvisorClaudeMdSaveRequest,
  type AppAdvisorClaudeMdSaveResponse,
  type AppAdvisorSettingsSaveRequest,
  type AppAdvisorWorkspaceSettingsFile,
} from '@canopy/desktop-shared/types';
import { withArchivedWorkspaceOperationLock } from './archived-containers';
import { expireAppAdvisorArchives } from './chat-archives';
import {
  loadAppAdvisorSettingsInDaemon,
  loadAppAdvisorInstructionsInDaemon,
  readAppAdvisorSettingsInDaemon,
  saveAppAdvisorInstructionsInDaemon,
  saveAppAdvisorSettingsInDaemon,
  scaffoldAppAdvisorHomeInDaemon,
} from './daemon-app-advisor-route';

export async function ensureAppAdvisorHomeScaffold(): Promise<void> {
  await scaffoldAppAdvisorHomeInDaemon();
}

export async function readAppAdvisorWorkspaceSettings(): Promise<AppAdvisorWorkspaceSettingsFile> {
  return readAppAdvisorSettingsInDaemon();
}

export interface SaveAppAdvisorWorkspaceSettingsOptions {
  readonly expectedConfigRevision?: number;
  readonly idempotencyKey?: string;
}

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

export async function loadAppAdvisorWorkspaceSettings(): Promise<AppAdvisorWorkspaceSettingsFile> {
  return withArchivedWorkspaceOperationLock(
    APP_ADVISOR_PROJECT_ID,
    async () => {
      const { settings, legacyExpiry } = await loadAppAdvisorSettingsInDaemon();
      if (legacyExpiry) {
        for (const id of legacyExpiry.entryIds) {
          await expireAppAdvisorArchives(id, legacyExpiry.beforeMs);
        }
      }
      return settings;
    },
  );
}

export async function initializeAppAdvisorWorkspace(): Promise<void> {
  await ensureAppAdvisorHomeScaffold();
  await loadAppAdvisorWorkspaceSettings();
}
