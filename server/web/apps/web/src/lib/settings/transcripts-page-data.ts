import 'server-only';
import { tryAuthorizeOrgTranscriptAccess } from '@/lib/org-transcripts/authz';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { isTranscriptExportStorageConfigured } from '@/lib/telemetry/transcript-export-storage';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

export interface TranscriptsPageAccess {
  storageAvailable: boolean;
}

export async function readTranscriptsPageAccess(
  userId: number,
  orgId: string,
): Promise<SettingsReadOutcome<TranscriptsPageAccess>> {
  const access = await tryAuthorizeOrgTranscriptAccess(userId, orgId);
  if (access === null) return SETTINGS_NOT_FOUND;
  return settingsReadOk({
    storageAvailable: isTranscriptExportStorageConfigured(),
  });
}

export async function readTranscriptsRouteAccess(
  orgId: string,
): Promise<TranscriptsPageAccess | null> {
  const viewer = await loadSettingsNavViewer();
  if (viewer === null) return null;
  const gate = await readTranscriptsPageAccess(viewer.id, orgId);
  return gate.status === 'ok' ? gate.data : null;
}
