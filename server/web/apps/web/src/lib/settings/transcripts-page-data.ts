import 'server-only';
import { tryAuthorizeOrgTranscriptAccess } from '@/lib/org-transcripts/authz';
import { loadSettingsNavViewer } from '@/lib/settings-nav/load-organization-settings-nav-model';
import { isTranscriptExportStorageConfigured } from '@/lib/telemetry/transcript-export-storage';
import {
  SETTINGS_NOT_FOUND,
  settingsReadOk,
  type SettingsReadOutcome,
} from './page-data-outcome';

/** The Transcripts pages' gate result for one explicit viewer. */
export interface TranscriptsPageAccess {
  /** Exports can be stored in this deployment; Export is off otherwise. */
  storageAvailable: boolean;
}

/**
 * The Transcripts pages' gate. Every refusal (non-member, Personal org, flag
 * off, not an owner) is `not_found`, so the page never reveals the feature or
 * why it was refused. The tab contents authorize again on every operation.
 */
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

/**
 * The gate for the signed-in viewer of a Transcripts web route, or `null`
 * for the route to answer not found.
 */
export async function readTranscriptsRouteAccess(
  orgId: string,
): Promise<TranscriptsPageAccess | null> {
  const viewer = await loadSettingsNavViewer();
  if (viewer === null) return null;
  const gate = await readTranscriptsPageAccess(viewer.id, orgId);
  return gate.status === 'ok' ? gate.data : null;
}
