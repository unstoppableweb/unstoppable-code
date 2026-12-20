import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_ACTIVITY_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyGrantName,
  type CoreActivityBgProcessStopOutcome,
  type CoreActivityBgProcessStopParams,
  type CoreActivityLiveBgTasksListParams,
  type CoreActivityLiveBgTasksListResult,
  type CoreActivityTaskOutputReadParams,
  type CoreActivityTaskOutputReadResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Desktop daemon-access client for `core.activity.bgProcess.stop`,
 * `core.activity.liveBgTasks.list`, and `core.activity.taskOutput.read`
 * (CAN-9912; Path C daemon half — IPC wiring in `activity-panel.ts` follows
 * `#12932` agent-host flip).
 */
export interface DaemonActivityBgTasksClient {
  stopBgProcess(
    params: CoreActivityBgProcessStopParams,
    signal?: AbortSignal,
  ): Promise<CoreActivityBgProcessStopOutcome>;
  listLiveBgTasks(
    params: CoreActivityLiveBgTasksListParams,
    signal?: AbortSignal,
  ): Promise<CoreActivityLiveBgTasksListResult>;
  readTaskOutput(
    params: CoreActivityTaskOutputReadParams,
    signal?: AbortSignal,
  ): Promise<CoreActivityTaskOutputReadResult>;
}

function wrapError(error: unknown): never {
  throw error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

async function acquireSession(
  grants: readonly CanopyGrantName[],
  signal?: AbortSignal,
): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:activity-bg-tasks',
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
export function createDaemonActivityBgTasksClient(): DaemonActivityBgTasksClient {
  return {
    async stopBgProcess(params, signal) {
      const client = await acquireSession([CORE_ACTIVITY_GRANTS.write], signal);
      try {
        const result = await client.instruction(
          'core.activity.bgProcess.stop',
          params,
          signal ? { signal } : undefined,
        );
        return result.outcome;
      } catch (error) {
        wrapError(error);
      }
    },
    async listLiveBgTasks(params, signal) {
      const client = await acquireSession([CORE_ACTIVITY_GRANTS.read], signal);
      try {
        return await client.query(
          'core.activity.liveBgTasks.list',
          params,
          signal ? { signal } : undefined,
        );
      } catch (error) {
        wrapError(error);
      }
    },
    async readTaskOutput(params, signal) {
      const client = await acquireSession([CORE_ACTIVITY_GRANTS.read], signal);
      try {
        return await client.query(
          'core.activity.taskOutput.read',
          params,
          signal ? { signal } : undefined,
        );
      } catch (error) {
        wrapError(error);
      }
    },
  };
}
