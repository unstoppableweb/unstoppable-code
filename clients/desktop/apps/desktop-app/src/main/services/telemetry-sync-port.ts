import type { OrgTelemetryEnforcement } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import {
  getTelemetrySyncService,
  type TelemetrySummariesSharing,
} from './telemetry-sync-service';

export interface TelemetrySyncPort {
  flushWorktreeNow(projectId: string, worktreeId: string): Promise<void>;
  refreshWorktreeMetadata(projectId: string, worktreeId: string): Promise<void>;
  refreshScopeFromPreferences(): Promise<void>;
  setTelemetryEnforcementByOrganization(
    byOrg: ReadonlyMap<string, OrgTelemetryEnforcement>,
  ): boolean;
  getSummariesSharing(): TelemetrySummariesSharing;
  subscribeSummariesSharing(listener: () => void): () => void;
}

const inProcessTelemetrySyncPort: TelemetrySyncPort = {
  flushWorktreeNow: (projectId, worktreeId) =>
    getTelemetrySyncService().flushWorktreeNow(projectId, worktreeId),
  refreshWorktreeMetadata: (projectId, worktreeId) =>
    getTelemetrySyncService().refreshWorktreeMetadata(projectId, worktreeId),
  refreshScopeFromPreferences: () =>
    getTelemetrySyncService().refreshScopeFromPreferences(),
  setTelemetryEnforcementByOrganization: (byOrg) =>
    getTelemetrySyncService().setTelemetryEnforcementByOrganization(byOrg),
  getSummariesSharing: () => getTelemetrySyncService().getSummariesSharing(),
  subscribeSummariesSharing: (listener) =>
    getTelemetrySyncService().subscribeSummariesSharing(listener),
};

export function getTelemetrySyncPort(): TelemetrySyncPort {
  return inProcessTelemetrySyncPort;
}
