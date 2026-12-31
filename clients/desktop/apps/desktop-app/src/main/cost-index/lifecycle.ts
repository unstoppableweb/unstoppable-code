import type {
  ArchivedContainerManifest,
  ArchivedContainerSummary,
} from '@canopy/desktop-shared/types';
import { toArchivedContainerSummary } from '@canopy/desktop-shared/lib/archived-container-contracts';

function reportCostLifecycleFailure(step: string, error: unknown): void {
  const kind = error instanceof Error ? error.name : typeof error;
  // eslint-disable-next-line no-console
  console.warn(`[cost-index] ${step} failed; continuing without it (${kind})`);
}

async function flushAudit(): Promise<void> {
  try {
    const { getObservabilityService } = await import('../observability');
    await getObservabilityService().flush();
  } catch {}
}

export const prepareEntryCostArchive: (
  projectId: string,
  worktreeId: string,
) => Promise<void> = flushAudit;

export async function captureEntryCostArchive(
  projectId: string,
  worktreeId: string,
  containerId: string,
): Promise<void> {
  try {
    await flushAudit();
    const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
    await onCostDaemon('core.cost.scope.archive', (session) =>
      session.instruction('core.cost.scope.archive', {
        projectId,
        worktreeId,
        containerId,
      }),
    );
  } catch (error) {
    reportCostLifecycleFailure('archive copy', error);
  }
}

export async function restoreEntryCostArchive(
  projectId: string,
  containerId: string,
  worktreeId: string,
  incarnation: string,
): Promise<void> {
  try {
    const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
    await onCostDaemon('core.cost.scope.restore', (session) =>
      session.instruction('core.cost.scope.restore', {
        projectId,
        containerId,
        worktreeId,
        incarnation,
      }),
    );
  } catch (error) {
    reportCostLifecycleFailure('restore', error);
  }
}

export async function finishEntryCostArchive(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
    await onCostDaemon('core.cost.scope.resume', (session) =>
      session.instruction('core.cost.scope.resume', { projectId, worktreeId }),
    );
  } catch (error) {
    reportCostLifecycleFailure('reopen after archive', error);
  }
}

export async function removeEntryCost(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  try {
    const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
    await onCostDaemon('core.cost.scope.retire', (session) =>
      session.instruction('core.cost.scope.retire', { projectId, worktreeId }),
    );
  } catch (error) {
    reportCostLifecycleFailure('retire', error);
  }
}

interface RetainedCostRead {
  readonly observedCostUsd: number | null;
  readonly bytes: number;
}

interface PendingRetainedRead {
  readonly containerId: string;
  readonly incarnation: string;
  readonly resolve: (read: RetainedCostRead | null) => void;
}

const pendingRetainedReads = new Map<string, PendingRetainedRead[]>();

async function flushRetainedReads(projectId: string): Promise<void> {
  const pending = pendingRetainedReads.get(projectId) ?? [];
  pendingRetainedReads.delete(projectId);
  if (pending.length === 0) return;
  try {
    const { onCostDaemon } = await import('../lib/daemon-cost-read-route');
    const { containers } = await onCostDaemon(
      'core.cost.retained.get',
      (session) =>
        session.query('core.cost.retained.get', {
          projectId,
          containers: pending.map(({ containerId, incarnation }) => ({
            containerId,
            incarnation,
          })),
        }),
    );
    const byId = new Map(
      containers.map((container) => [container.containerId, container]),
    );
    for (const request of pending)
      request.resolve(byId.get(request.containerId) ?? null);
  } catch {
    for (const request of pending) request.resolve(null);
  }
}

export function readRetainedEntryCost(
  projectId: string,
  containerId: string,
  incarnation: string,
): Promise<RetainedCostRead | null> {
  return new Promise((resolve) => {
    let pending = pendingRetainedReads.get(projectId);
    if (pending === undefined) {
      pending = [];
      pendingRetainedReads.set(projectId, pending);
      queueMicrotask((): void => {
        void flushRetainedReads(projectId);
      });
    }
    pending.push({ containerId, incarnation, resolve });
  });
}

export async function archivedContainerSummaryWithCost(
  manifest: ArchivedContainerManifest,
): Promise<ArchivedContainerSummary> {
  const summary = toArchivedContainerSummary(manifest);
  const read = await readRetainedEntryCost(
    manifest.projectId,
    manifest.id,
    manifest.createdAt,
  );
  return read?.observedCostUsd === null || read === null
    ? summary
    : { ...summary, observedCostUsd: read.observedCostUsd };
}
