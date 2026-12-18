import type { OrgTelemetryEnforcement } from '@canopy/desktop-shared/lib/telemetry-enforcement';
import type { TelemetrySyncStatus } from '@canopy/desktop-shared/types';
import type { TelemetrySyncHealthSnapshot } from './telemetry-sync-pause';
import {
  getTelemetrySyncService,
  type TelemetrySummariesSharing,
} from './telemetry-sync-service';

/**
 * The narrow surface that Electron main modules use to reach telemetry sync
 * (CAN-9905 T1). `TelemetrySyncService` stays the only writer of the sync map
 * and the upload queue. This port only forwards to it, so callers no longer
 * name the singleton. The later single-owner cutover replaces
 * `getTelemetrySyncPort`'s implementation with core-daemon calls and leaves
 * the callers alone. Members keep the service's exact signatures today. The
 * synchronous ones (`getSummariesSharing`, `setTelemetryEnforcementByOrganization`,
 * `getStatus`, `getHealthSnapshot`) read or replace in-process state; the
 * cutover has to make them asynchronous or serve them from a mirrored
 * snapshot, and that change is left to that PR.
 */
export interface TelemetrySyncPort {
  /** Uploads one worktree's pending telemetry now (a session ended). */
  flushWorktreeNow(projectId: string, worktreeId: string): Promise<void>;
  /**
   * Queues an envelope-only metadata refresh for one worktree (a Work Entry
   * rename or status change). `targetOrganizationId` is the service's
   * explicit-organization override; omitted means owner-routed.
   */
  refreshWorktreeMetadata(
    projectId: string,
    worktreeId: string,
    targetOrganizationId?: string | null,
  ): Promise<void>;
  /** Re-reads the per-data-type sharing choices from preferences. */
  refreshScopeFromPreferences(): Promise<void>;
  /**
   * Replaces the organization-enforced policy. Returns whether the
   * effective policy changed.
   */
  setTelemetryEnforcementByOrganization(
    byOrg: ReadonlyMap<string, OrgTelemetryEnforcement>,
  ): boolean;
  /** Effective `summaries` sharing, as Agent Ledger sync follows it. */
  getSummariesSharing(): TelemetrySummariesSharing;
  /** Calls `listener` after `summaries` sharing changes; returns the unsubscribe. */
  subscribeSummariesSharing(listener: () => void): () => void;
  /** The sync status the pause monitor republishes. */
  getStatus(): TelemetrySyncStatus;
  /** Calls `listener` with each new sync status; returns the unsubscribe. */
  subscribeStatus(listener: (status: TelemetrySyncStatus) => void): () => void;
  /** Read-only queue and upload health for pause detection. */
  getHealthSnapshot(): TelemetrySyncHealthSnapshot;
}

/**
 * Forwards each call to the process singleton, which is looked up per call.
 * The service is built on first use, the same moment as when callers called
 * `getTelemetrySyncService()` directly.
 */
const inProcessTelemetrySyncPort: TelemetrySyncPort = {
  flushWorktreeNow: (projectId, worktreeId) =>
    getTelemetrySyncService().flushWorktreeNow(projectId, worktreeId),
  refreshWorktreeMetadata: (projectId, worktreeId, targetOrganizationId) =>
    getTelemetrySyncService().refreshWorktreeMetadata(
      projectId,
      worktreeId,
      targetOrganizationId,
    ),
  refreshScopeFromPreferences: () =>
    getTelemetrySyncService().refreshScopeFromPreferences(),
  setTelemetryEnforcementByOrganization: (byOrg) =>
    getTelemetrySyncService().setTelemetryEnforcementByOrganization(byOrg),
  getSummariesSharing: () => getTelemetrySyncService().getSummariesSharing(),
  subscribeSummariesSharing: (listener) =>
    getTelemetrySyncService().subscribeSummariesSharing(listener),
  getStatus: () => getTelemetrySyncService().getStatus(),
  subscribeStatus: (listener) =>
    getTelemetrySyncService().subscribeStatus(listener),
  getHealthSnapshot: () => getTelemetrySyncService().getHealthSnapshot(),
};

/** The telemetry sync port for Electron main callers. */
export function getTelemetrySyncPort(): TelemetrySyncPort {
  return inProcessTelemetrySyncPort;
}
