import {
  retryPastEndedElectronDaemonLease,
  waitForElectronDaemonRetryLease,
} from './electron-daemon-retry-lease';
import { retryElectronW5RecordPorts } from './electron-w5-record-port';
import type { ReadEvidenceCursor } from '@canopy/desktop-shared/lib/bounded-read-evidence';
import { snapshotFilesWorkCounters } from '@canopy/desktop-shared/node/work-counters';
import { BRAND } from '@canopy/brand/current';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';
import {
  createDaemonFilesRoute,
  type DaemonFilesRouteSender,
  type ObservedDaemonFilesRoute,
  type FilesRouteEvidenceSnapshot,
} from './daemon-files-route';
import { disposeDesktopDaemonDocumentBytesRoute } from './daemon-document-bytes-route';
import { disposeDesktopDaemonPathPreviewRoute } from './daemon-path-preview-route';
import { isLocalWindowCaller } from './daemon-read-route-guard';
import { flushTelemetrySyncBeforeDaemonTeardown } from '../lib/daemon-telemetry-sync-route';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import {
  disposeElectronDaemonCallerLifetimes,
  disposeElectronDaemonConnections,
  getElectronDaemonCallerLifetime,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isElectronW5HandoffPending,
  setElectronDaemonFilesConsumerEnabled,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';

let route: ObservedDaemonFilesRoute | undefined;

export function getDesktopDaemonFilesRoute(): ObservedDaemonFilesRoute {
  if (route) return route;
  const health = getElectronDaemonHealth();
  setElectronDaemonFilesConsumerEnabled(true);
  route = createDaemonFilesRoute({
    lifetime: getElectronDaemonCallerLifetime(),
    connections: getElectronDaemonConnections,
    hostContext: getElectronDaemonFilesContext,
    coworkManagedDirName: BRAND.storage.projectConfigDirNames[0],
    displayDataRoot: getCanopyDataDir,
    workspaceType: getWorkspaceType,
    resolveWorktreeTargetIds,
    reachability: {
      isLatched: () => health.isLatched() || isElectronW5HandoffPending(),
      noteFallback: (reason) => health.noteFallback('files_reads', reason),
    },
  });
  return route;
}

export function retryDesktopDaemonFilesConnection(
  sender: DaemonFilesRouteSender,
  caller: CanopyCallerDescriptor,
): Promise<BackgroundServiceStatus> {
  const health = getElectronDaemonHealth();
  if (!isLocalWindowCaller(caller, sender.id) || isElectronW5HandoffPending())
    return Promise.resolve(health.getStatus());
  const retryFiles = async (): Promise<boolean> => {
    const host = await getElectronDaemonFilesContext();
    await retryPastEndedElectronDaemonLease(async () => {
      const session = await getElectronDaemonConnections().get(
        { ...caller, authorityId: host.authorityId },
        getElectronDaemonCallerLifetime().ownerFor(sender),
        { reprobe: true },
      );
      await waitForElectronDaemonRetryLease(session);
    });
    return true;
  };
  return health.retry(async () => {
    const results = await Promise.allSettled([
      retryFiles(),
      retryElectronW5RecordPorts(),
    ]);
    return results.every(
      (result) => result.status === 'fulfilled' && result.value,
    );
  });
}

export async function disposeElectronDaemonFiles(): Promise<void> {
  await flushTelemetrySyncBeforeDaemonTeardown().catch(() => undefined);
  route?.dispose();
  disposeDesktopDaemonDocumentBytesRoute();
  disposeDesktopDaemonPathPreviewRoute();
  if (isW5DaemonFlipCompiled()) disposeElectronDaemonCallerLifetimes();
  else await disposeElectronDaemonConnections();
}

export interface DesktopFilesEvidenceSnapshot {
  source: 'desktop-main-files-singleton-v1';
  route: FilesRouteEvidenceSnapshot | null;
  counters: ReturnType<typeof snapshotFilesWorkCounters>;
}

export function snapshotDesktopFilesEvidence(
  after?: ReadEvidenceCursor,
): DesktopFilesEvidenceSnapshot {
  return {
    source: 'desktop-main-files-singleton-v1',
    route: route?.observe(after) ?? null,
    counters: snapshotFilesWorkCounters(),
  };
}

const EVIDENCE_GLOBAL = '__CANOPY_FILES_MAIN_EVIDENCE__';
if (!Object.getOwnPropertyDescriptor(globalThis, EVIDENCE_GLOBAL)) {
  Object.defineProperty(globalThis, EVIDENCE_GLOBAL, {
    value: Object.freeze({ snapshot: snapshotDesktopFilesEvidence }),
  });
}
