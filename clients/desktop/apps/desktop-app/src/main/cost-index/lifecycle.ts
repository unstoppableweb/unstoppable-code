import type {
  ArchivedContainerManifest,
  ArchivedContainerSummary,
} from '@canopy/desktop-shared/types';
import { toArchivedContainerSummary } from '@canopy/desktop-shared/lib/archived-container-contracts';

/*
 * Cost follows an entry through archive, restore and deletion, but it never
 * decides whether they happen. The cost index runs on core-daemon, its only
 * writer (CAN-9905, Ruling 15:13 C): each hook here is one main->daemon call
 * and best-effort. A failure is reported without entry content and the
 * entry's own operation carries on; the worst outcome is an entry whose
 * retained cost is stale or absent. Main writes no cost file.
 */

function reportCostLifecycleFailure(step: string, error: unknown): void {
  // The error's name only: messages can carry host paths.
  const kind = error instanceof Error ? error.name : typeof error;
  // eslint-disable-next-line no-console
  console.warn(`[cost-index] ${step} failed; continuing without it (${kind})`);
}

async function flushAudit(): Promise<void> {
  try {
    const { getObservabilityService } = await import('../observability');
    await getObservabilityService().flush();
  } catch {
    // The daemon reads what is on disk; its next pass reads the rest.
  }
}

/** Before the archive's mutation lock: main's finished turns reach disk. */
export const prepareEntryCostArchive: (
  projectId: string,
  worktreeId: string,
) => Promise<void> = flushAudit;

/**
 * The daemon catches the entry up, seals it and keeps the sealed copy as the
 * container's cost, in its own root. A failed copy never stops the archive.
 */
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
    // The archive keeps every other payload and shows no retained cost.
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
    // The restored entry starts without its earlier cost.
    reportCostLifecycleFailure('restore', error);
  }
}

/** The retained copy stays sealed; a still-live entry can survive archive rollback. */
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

/**
 * The daemon retires the entry and removes its files. A daemon that can't
 * take it leaves them to its collector, which drops an entry's files once the
 * entry is gone; main never removes daemon files.
 */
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

/** One daemon read per project for the containers asked in the same tick. */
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

/** A container's retained cost from the daemon, or null when it can't answer. */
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

/** The archive list reads a small sealed total from the daemon. */
export async function archivedContainerSummaryWithCost(
  manifest: ArchivedContainerManifest,
): Promise<ArchivedContainerSummary> {
  const summary = toArchivedContainerSummary(manifest);
  const read = await readRetainedEntryCost(
    manifest.projectId,
    manifest.id,
    manifest.createdAt,
  );
  // Unreadable, unrecorded or unavailable: the entry is listed without a cost.
  return read?.observedCostUsd === null || read === null
    ? summary
    : { ...summary, observedCostUsd: read.observedCostUsd };
}
