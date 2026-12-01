import type {
  ListSessionExportsResponse,
  SessionExportRecord,
  SessionExportUploadMetadata,
} from '@canopy/protocol/session-exports';

export type SessionExportRepoApiItem =
  SessionExportUploadMetadata['repos'][number];
export type SessionExportApiItem = SessionExportRecord;
export type SessionExportApiListResponse = ListSessionExportsResponse;
export type { SessionExportUploadMetadata };

interface SessionExportMetadataRecord {
  externalId: string;
  title: string;
  workspaceName: string;
  workspaceType: string;
  manifestVersion: number;
  appVersion: string;
  sourceChatId: string;
  claudeSessionId: string | null;
  codexThreadId: string | null;
  repos: unknown;
  sizeBytes: number;
  contentHash: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Explicit metadata-only projection for every non-bundle query. Keep `bundle`
 * out of this selector so list/detail/upload responses never load the bytea.
 */
export const SESSION_EXPORT_METADATA_SELECT = {
  externalId: true,
  title: true,
  workspaceName: true,
  workspaceType: true,
  manifestVersion: true,
  appVersion: true,
  sourceChatId: true,
  claudeSessionId: true,
  codexThreadId: true,
  repos: true,
  sizeBytes: true,
  contentHash: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function toSessionExportApiItem(
  sessionExport: SessionExportMetadataRecord,
): SessionExportApiItem {
  return {
    id: sessionExport.externalId,
    title: sessionExport.title,
    workspaceName: sessionExport.workspaceName,
    workspaceType: sessionExport.workspaceType,
    manifestVersion: sessionExport.manifestVersion,
    appVersion: sessionExport.appVersion,
    sourceChatId: sessionExport.sourceChatId,
    ...(sessionExport.claudeSessionId
      ? { claudeSessionId: sessionExport.claudeSessionId }
      : {}),
    ...(sessionExport.codexThreadId
      ? { codexThreadId: sessionExport.codexThreadId }
      : {}),
    repos: sessionExport.repos as SessionExportRepoApiItem[],
    contentHash: sessionExport.contentHash,
    sizeBytes: sessionExport.sizeBytes,
    createdAt: sessionExport.createdAt.toISOString(),
    updatedAt: sessionExport.updatedAt.toISOString(),
  };
}
