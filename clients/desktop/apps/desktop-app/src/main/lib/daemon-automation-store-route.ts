import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  AUTOMATION_STORE_GRANT,
  type AutomationEdit,
  type AutomationRunFind,
  type AutomationRunSettle,
  type AutomationRunSettled,
  type AutomationStateCommit,
  type AutomationStateResult,
  type CanopyJsonValue,
  type CoreAutomationRunRecord,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
  type DaemonPipelineOwnerAnswer,
} from '../pipelines/daemon-pipeline-owner';

export const DAEMON_AUTOMATION_STORE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
const lifetime = new AbortController();

export class AutomationStoreNotSent extends CanopyOperationError {}

async function storeClient(): Promise<ElectronDaemonClient> {
  try {
    const { authorityId } = await getElectronDaemonFilesContext();
    const { client } = await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:automation-store',
        authorityId,
        interfaceKind: 'desktop',
        grants: [AUTOMATION_STORE_GRANT],
      },
      lifetime.signal,
    );
    return client;
  } catch (error) {
    throw new AutomationStoreNotSent(
      {
        kind: 'unavailable',
        message: 'The workflow service is unavailable. Try again shortly.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

async function withStore<T>(
  send: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  try {
    const platform = hostPlatformOperatingSystem();
    if (!platform || !DAEMON_AUTOMATION_STORE_PLATFORMS[platform])
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Workflow storage is unavailable on this platform.',
        retry: { kind: 'never' },
      });
    getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
    const client = await storeClient();
    return await send(client);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof CanopyClientError)
      throw new CanopyOperationError(error.payload, error);
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message: 'The workflow service is unavailable. Reload before saving.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
}

export function readAutomationState(): Promise<AutomationStateResult> {
  return withStore((client) => client.query('core.automation.state.get', {}));
}
export function commitAutomationState(
  params: AutomationStateCommit,
  edit?: AutomationEdit,
): Promise<{ revision: string; updatedAt: string }> {
  return withStore((client) => {
    if (!edit)
      return client.instruction('core.automation.state.commit', params);
    const change = { ...params, activityId: edit.activityId };
    switch (edit.kind) {
      case 'create':
        return client.instruction('core.automation.create', change);
      case 'update':
        return client.instruction('core.automation.update', change);
      case 'delete':
        return client.instruction('core.automation.delete', change);
    }
  });
}
export async function migrateAutomationRuns(): Promise<void> {
  await withStore((client) =>
    client.instruction('core.automation.run.migrate', {}),
  );
}

let tail = Promise.resolve();
function enqueue<T>(
  send: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const next = tail.then(() => withStore(send));
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
async function find(
  activityId: string,
  by: AutomationRunFind['by'],
): Promise<CoreAutomationRunRecord | null> {
  return (
    await enqueue((client) =>
      client.query('core.automation.run.find', { activityId, by }),
    )
  ).run;
}

export function settleAutomationRun(
  params: AutomationRunSettle,
): Promise<AutomationRunSettled> {
  const settle = structuredClone(params);
  return enqueue((client) =>
    client.instruction('core.automation.run.settle', settle),
  );
}

export const automationArchive = {
  waitForPendingWrites(activityId: string): Promise<void> {
    void activityId;
    return tail;
  },
  async appendRun(run: CoreAutomationRunRecord): Promise<void> {
    const record = structuredClone(run);
    await enqueue((client) =>
      client.instruction('core.automation.run.append', { run: record }),
    );
  },
  async deleteActivityArchive(activityId: string): Promise<void> {
    await enqueue((client) =>
      client.instruction('core.automation.run.delete', { activityId }),
    );
  },
  async pruneAll(retentionDays: number): Promise<void> {
    await enqueue((client) =>
      client.instruction('core.automation.run.prune', { retentionDays }),
    );
  },
  settlement(
    activityId: string,
    startedAt: string,
  ): Promise<{ newer: boolean; failures: number }> {
    return enqueue((client) =>
      client.query('core.automation.run.settlement', { activityId, startedAt }),
    );
  },
  findRun(
    activityId: string,
    id: string,
  ): Promise<CoreAutomationRunRecord | null> {
    return find(activityId, { kind: 'run', id });
  },
  findRunByPipelineExecution(
    activityId: string,
    id: string,
  ): Promise<CoreAutomationRunRecord | null> {
    return find(activityId, { kind: 'pipeline', id });
  },
};

export interface AutomationDuePassResult {
  status: 'done' | 'busy' | 'not_ready';
  unconfirmed: { activityId: string; runId: string }[];
  live?: string[];
}
export type AutomationDuePass = (request: {
  activityIds: readonly string[];
  revision: string | null;
}) => Promise<AutomationDuePassResult>;

export type AutomationManageOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.automation.manage' }
>;
export type AutomationManageOwner = (
  request: AutomationManageOwnerRequest,
) => Promise<Record<string, CanopyJsonValue>>;

let duePass: AutomationDuePass | null = null;
let manageOwner: AutomationManageOwner | null = null;

function ownerFailure(message: string): DaemonPipelineOwnerAnswer {
  return {
    result: {
      status: 'failure',
      failureReason: null,
      message,
      outputs: {},
    },
  };
}

function serveAutomationOwnerScope(): void {
  setDaemonPipelineOwnerScopeHandler('core:automation', null);
  if (!duePass && !manageOwner) return;
  setDaemonPipelineOwnerScopeHandler(
    'core:automation',
    async ({ request }): Promise<DaemonPipelineOwnerAnswer> => {
      if (request.action === 'owner.automation.run.execute' && duePass) {
        const answer = await duePass(request);
        return {
          result: {
            status: 'owner',
            value: { kind: 'automation.run.execute', ...answer },
          },
        };
      }
      if (request.action === 'owner.automation.manage' && manageOwner) {
        const response = await manageOwner(request);
        return {
          result: {
            status: 'owner',
            value: { kind: 'automation.manage', response },
          },
        };
      }
      return ownerFailure(`Unsupported automation request ${request.action}.`);
    },
  );
  void ensureDaemonPipelineOwnerSettlement().catch(() => undefined);
}

export function serveAutomationDuePasses(pass: AutomationDuePass | null): void {
  duePass = pass;
  serveAutomationOwnerScope();
}

export function serveAutomationManage(
  owner: AutomationManageOwner | null,
): void {
  manageOwner = owner;
  serveAutomationOwnerScope();
}
