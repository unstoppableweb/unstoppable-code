import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type {
  ArchivedContainerDiskUsage,
  ArchivedContainerManifest,
} from '@canopy/desktop-shared/types';
import { getResolvedGitExecutableForSpawn } from './git-executable';
import {
  broadcastArchivedContainersChanged,
  commitArchivedContainer,
  readArchivedContainerManifest,
  withArchivedContainerOperationLock,
} from './archived-containers';
import { getArchivedContainerDir } from './paths';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { runArchiveIoRequest } from '../archive/desktop-archive-io-runner';

export async function persistArchivedContainerDiskUsage(
  projectId: string,
  containerId: string,
): Promise<ArchivedContainerDiskUsage | null> {
  validateId(projectId, 'projectId');
  validateId(containerId, 'containerId');
  let manifest: ArchivedContainerManifest;
  try {
    manifest = await readArchivedContainerManifest(projectId, containerId);
  } catch {
    return null;
  }
  const computedAt = new Date().toISOString();
  const measured = await runArchiveIoRequest({
    version: 1,
    type: 'measure-disk-usage',
    requestId: randomUUID(),
    operationId: `archive:${projectId}:${containerId}:measure-disk-usage`,
    projectId,
    containerId,
    expectedCreatedAt: manifest.createdAt,
    input: {
      git: {
        executable: await getResolvedGitExecutableForSpawn(process.env),
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ),
      },
      containerDirectory: getArchivedContainerDir(projectId, containerId),
      repositories:
        manifest.version === 2 ? manifest.gitState.repositories : [],
      computedAt,
    },
  });
  const diskUsage = await withRetainedCostBytes(
    measured,
    projectId,
    containerId,
    manifest.createdAt,
  );
  return withArchivedContainerOperationLock(
    projectId,
    containerId,
    async () => {
      let current: ArchivedContainerManifest;
      try {
        current = await readArchivedContainerManifest(projectId, containerId);
      } catch {
        return null;
      }
      if (current.createdAt !== manifest.createdAt) {
        return null;
      }
      const existing = current.diskUsage;
      if (
        existing !== undefined &&
        existing.filesBytes === diskUsage.filesBytes &&
        existing.gitBytes === diskUsage.gitBytes &&
        existing.gitBytesComplete === diskUsage.gitBytesComplete &&
        existing.totalBytes === diskUsage.totalBytes
      ) {
        return existing;
      }
      await commitArchivedContainer({ ...current, diskUsage });
      broadcastArchivedContainersChanged(projectId);
      return diskUsage;
    },
  );
}

const MAX_CONCURRENT_MEASUREMENTS = 2;
const inFlightMeasurements = new Map<string, Promise<void>>();
const queuedMeasurements: Array<{
  key: string;
  projectId: string;
  containerId: string;
}> = [];
const queuedMeasurementKeys = new Set<string>();
const queuedRemeasurements = new Set<string>();
const attemptedIncompleteRetries = new Set<string>();

function drainScheduledMeasurements(): void {
  while (
    inFlightMeasurements.size < MAX_CONCURRENT_MEASUREMENTS &&
    queuedMeasurements.length > 0
  ) {
    const next = queuedMeasurements.shift();
    if (next === undefined) return;
    queuedMeasurementKeys.delete(next.key);
    const pending = persistArchivedContainerDiskUsage(
      next.projectId,
      next.containerId,
    )
      .then(() => undefined)
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('Failed to measure archived container disk usage.', {
          projectId: next.projectId,
          containerId: next.containerId,
          error,
        });
      })
      .finally(() => {
        if (inFlightMeasurements.get(next.key) === pending) {
          inFlightMeasurements.delete(next.key);
        }
        if (queuedRemeasurements.delete(next.key)) {
          enqueueScheduledMeasurement(
            next.key,
            next.projectId,
            next.containerId,
          );
        }
        drainScheduledMeasurements();
      });
    inFlightMeasurements.set(next.key, pending);
  }
}

function enqueueScheduledMeasurement(
  key: string,
  projectId: string,
  containerId: string,
): void {
  queuedMeasurements.push({ key, projectId, containerId });
  queuedMeasurementKeys.add(key);
  drainScheduledMeasurements();
}

export function scheduleArchivedContainerDiskUsage(
  projectId: string,
  containerId: string,
  options?: { forceAfterCurrent?: boolean; retryIncomplete?: boolean },
): void {
  const key = `${projectId}:${containerId}`;
  if (options?.retryIncomplete === true) {
    if (attemptedIncompleteRetries.has(key)) {
      return;
    }
    attemptedIncompleteRetries.add(key);
  }
  if (inFlightMeasurements.has(key) || queuedMeasurementKeys.has(key)) {
    if (options?.forceAfterCurrent === true) {
      queuedRemeasurements.add(key);
    }
    return;
  }
  enqueueScheduledMeasurement(key, projectId, containerId);
}

export async function withRetainedCostBytes(
  usage: ArchivedContainerDiskUsage,
  projectId: string,
  containerId: string,
  createdAt: string,
): Promise<ArchivedContainerDiskUsage> {
  try {
    const { getArchivedContainerCostDir } = await import('./paths');
    try {
      await lstat(getArchivedContainerCostDir(projectId, containerId));
      return usage;
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') return usage;
    }
    const { readRetainedEntryCost } = await import('../cost-index/lifecycle');
    const read = await readRetainedEntryCost(projectId, containerId, createdAt);
    if (read === null || read.bytes <= 0) return usage;
    return {
      ...usage,
      filesBytes: usage.filesBytes + read.bytes,
      totalBytes: usage.totalBytes + read.bytes,
    };
  } catch {
    return usage;
  }
}
