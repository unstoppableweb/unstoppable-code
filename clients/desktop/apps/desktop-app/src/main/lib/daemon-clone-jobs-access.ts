import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_CLONE_JOB_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyGrantName,
  type CoreCloneJobSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Desktop daemon-access client for `core.cloneJob.{list,background,cancel,
 * dismiss,events}` (CAN-9912; Path C daemon half — IPC wiring in
 * `ipc/clone-jobs.ts` and `ipc/workspaces.ts` follows `#14696`/`#14443`).
 */
export interface DaemonCloneJobsClient {
  list(signal?: AbortSignal): Promise<CoreCloneJobSnapshot[]>;
  background(jobId: string, signal?: AbortSignal): Promise<boolean>;
  cancel(jobId: string, signal?: AbortSignal): Promise<void>;
  dismiss(jobId: string, signal?: AbortSignal): Promise<boolean>;
  subscribe(
    onChanged: (jobs: CoreCloneJobSnapshot[]) => void,
    signal?: AbortSignal,
  ): Promise<() => void>;
}

function wrapError(error: unknown): never {
  throw error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

async function acquireSession(
  clientInstanceId:
    | 'electron-main:clone-jobs'
    | 'electron-main:clone-jobs-events',
  grants: readonly CanopyGrantName[],
  signal?: AbortSignal,
): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  return (
    await getElectronDaemonConnections().get(
      caller,
      signal ?? new AbortController().signal,
    )
  ).client;
}

/** Creates a typed client over Electron main's shared daemon session. */
export function createDaemonCloneJobsClient(): DaemonCloneJobsClient {
  return {
    async list(signal) {
      const client = await acquireSession(
        'electron-main:clone-jobs',
        [CORE_CLONE_JOB_GRANTS.read],
        signal,
      );
      try {
        const result = await client.query(
          'core.cloneJob.list',
          {},
          signal ? { signal } : undefined,
        );
        return result.jobs;
      } catch (error) {
        wrapError(error);
      }
    },
    async background(jobId, signal) {
      const client = await acquireSession(
        'electron-main:clone-jobs',
        [CORE_CLONE_JOB_GRANTS.write],
        signal,
      );
      try {
        const result = await client.instruction(
          'core.cloneJob.background',
          { jobId },
          signal ? { signal } : undefined,
        );
        return result.backgrounded;
      } catch (error) {
        wrapError(error);
      }
    },
    async cancel(jobId, signal) {
      const client = await acquireSession(
        'electron-main:clone-jobs',
        [CORE_CLONE_JOB_GRANTS.write],
        signal,
      );
      try {
        await client.instruction(
          'core.cloneJob.cancel',
          { jobId },
          signal ? { signal } : undefined,
        );
      } catch (error) {
        wrapError(error);
      }
    },
    async dismiss(jobId, signal) {
      const client = await acquireSession(
        'electron-main:clone-jobs',
        [CORE_CLONE_JOB_GRANTS.write],
        signal,
      );
      try {
        const result = await client.instruction(
          'core.cloneJob.dismiss',
          { jobId },
          signal ? { signal } : undefined,
        );
        return result.dismissed;
      } catch (error) {
        wrapError(error);
      }
    },
    async subscribe(onChanged, signal) {
      const client = await acquireSession(
        'electron-main:clone-jobs-events',
        [CORE_CLONE_JOB_GRANTS.read],
        signal,
      );
      try {
        const handle = await client.openStream('core.cloneJob.events', {
          cursor: null,
        });
        const unsubscribe = handle.onFrame((frame) => {
          if (frame.kind === 'item') {
            onChanged(frame.item.jobs);
          }
        });
        return () => {
          unsubscribe();
          handle.close();
        };
      } catch (error) {
        wrapError(error);
      }
    },
  };
}
