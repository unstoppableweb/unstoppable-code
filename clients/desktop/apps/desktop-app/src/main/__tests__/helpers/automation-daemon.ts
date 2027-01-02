import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  AutomationStore,
  createAutomationStoreModule,
} from '@canopy/core-runtime/node/automation/module';
import { createCoreAutomationRunListHandlers } from '@canopy/core-runtime/node/automation/run-list';
import {
  notLiveEnd,
  staleRunCandidates,
} from '@canopy/core-runtime/node/automation/settlement';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  AUTOMATION_MANAGE_GRANT,
  AUTOMATION_STORE_GRANT,
  AUTOMATION_GRANTS,
  AutomationManageChangeSchema,
  AutomationManageResultSchema,
  WorkerPipelineOwnerRequestSchema,
  WorkerPipelineOwnerResultSchema,
  AutomationStateResultSchema,
  AutomationSettlementSchema,
  AutomationCommitResultSchema,
  AutomationRunSettledSchema,
  CoreAutomationRunRecordSchema,
  CoreAutomationRunListResultSchema,
  CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import { getDataDir } from '../../lib/paths';
import type * as Store from '../../lib/daemon-automation-store-route';
import type * as Runs from '../../lib/daemon-automation-run-route';
import type * as Manage from '../../automations/daemon-automation-manage-route';
import {
  automationManageApproveParams,
  automationManageDeleteParams,
  automationManageInstallCapabilityPackageParams,
  automationManageInstallSharedParams,
  automationManageMoveParams,
  readAutomationManageCapabilityPackage,
  readAutomationManageInstallShared,
  readAutomationManageList,
  readAutomationManageMove,
  readAutomationManageMutation,
  sendAutomationManageUpdate,
  toAutomationManageCreateRequest,
  withAutomationManageTicket,
} from '../../automations/automation-manage-route-core';

export class AutomationStoreNotSent extends CanopyOperationError {}

const callerWith = (
  clientInstanceId: string,
  ...grants: CanopyCallerDescriptor['grants']
): { caller: CanopyCallerDescriptor } => ({
  caller: {
    principalId: 'local-desktop-user',
    authorityId: 'desktop',
    clientInstanceId,
    interfaceKind: 'desktop',
    grants,
  },
});
const asStore = callerWith(
  'electron-main:automation-store',
  AUTOMATION_STORE_GRANT,
  AUTOMATION_GRANTS.read,
);
const asManager = callerWith(
  'electron-main:automation-manage',
  AUTOMATION_MANAGE_GRANT,
);

interface AutomationDaemonCalls {
  running: Map<Promise<unknown>, string>;
  started: number;
}
function calls(): AutomationDaemonCalls {
  const key = Symbol.for('canopy.test.automation-daemon.calls');
  const existing: unknown = Reflect.get(globalThis, key);
  if (existing) return existing as AutomationDaemonCalls;
  const created: AutomationDaemonCalls = { running: new Map(), started: 0 };
  Reflect.set(globalThis, key, created);
  return created;
}
function tracked<T>(operation: string, call: Promise<T>): Promise<T> {
  const state = calls();
  state.started += 1;
  state.running.set(call, operation);
  return call.finally((): void => {
    state.running.delete(call);
  });
}

let manageOwner: Parameters<typeof Store.serveAutomationManage>[0] = null;
export const serveAutomationManage: typeof Store.serveAutomationManage = (
  owner,
) => {
  manageOwner = owner;
};

const dispatchers = new Map<string, CanopyDispatcher>();
function dispatcher(): CanopyDispatcher {
  const root = getDataDir();
  const open = dispatchers.get(root);
  if (open) return open;
  const module = createAutomationStoreModule(
    new AutomationStore(root, flushDirectory, process.platform === 'win32'),
    undefined,
    {
      async raise(request) {
        const owner = manageOwner;
        if (!owner) return null;
        const envelope = WorkerPipelineOwnerRequestSchema.parse(request);
        if (envelope.action !== 'owner.automation.manage') return null;
        const value = WorkerPipelineOwnerResultSchema.parse({
          kind: 'automation.manage',
          response: await owner(envelope),
        });
        return value.kind === 'automation.manage' ? value.response : null;
      },
    },
  );
  const created = createCanopyDispatcher({
    profile: 'core+worker',
    definitions: {
      ...module.definitions,
      queries: {
        ...module.definitions.queries,
        ...CORE_AUTOMATION_RUN_QUERY_DEFINITIONS,
      },
    },
    handlers: {
      ...module.handlers,
      queries: {
        ...module.handlers.queries,
        ...createCoreAutomationRunListHandlers({ dataRoot: root }),
      },
    },
  });
  dispatchers.set(root, created);
  return created;
}
const query = (
  operation: string,
  params: unknown,
  as = asStore,
): Promise<unknown> =>
  tracked(operation, dispatcher().query(operation, params, as));
const instruct = (
  operation: string,
  params: unknown,
  as = asStore,
): Promise<unknown> =>
  tracked(operation, dispatcher().instruction(operation, params, as));
const asSent = (params: unknown): unknown => JSON.parse(JSON.stringify(params));

export const listAutomationRunsInDaemon: typeof Runs.listAutomationRunsInDaemon =
  async (params) =>
    CoreAutomationRunListResultSchema.parse(
      await query('core.automation.run.list', params),
    );
export const readAutomationState: typeof Store.readAutomationState = async () =>
  AutomationStateResultSchema.parse(
    await query('core.automation.state.get', {}),
  );
export const commitAutomationState: typeof Store.commitAutomationState = async (
  params,
  edit,
) =>
  AutomationCommitResultSchema.parse(
    await instruct(
      edit ? `core.automation.${edit.kind}` : 'core.automation.state.commit',
      edit ? { ...params, activityId: edit.activityId } : params,
    ),
  );
export const migrateAutomationRuns: typeof Store.migrateAutomationRuns =
  async () => {
    await instruct('core.automation.run.migrate', {});
  };
const find = async (
  activityId: string,
  kind: 'run' | 'pipeline',
  id: string,
): Promise<z.output<typeof CoreAutomationRunRecordSchema> | null> =>
  z
    .strictObject({ run: CoreAutomationRunRecordSchema.nullable() })
    .parse(
      await query('core.automation.run.find', { activityId, by: { kind, id } }),
    ).run;
export const settleAutomationRun: typeof Store.settleAutomationRun = async (
  params,
) =>
  AutomationRunSettledSchema.parse(
    await instruct('core.automation.run.settle', asSent(params)),
  );
export const automationArchive: typeof Store.automationArchive = {
  waitForPendingWrites: () => Promise.resolve(),
  async appendRun(run) {
    await instruct('core.automation.run.append', asSent({ run }));
  },
  async deleteActivityArchive(activityId) {
    await instruct('core.automation.run.delete', { activityId });
  },
  async pruneAll(retentionDays) {
    await instruct('core.automation.run.prune', { retentionDays });
  },
  settlement: async (activityId, startedAt) =>
    AutomationSettlementSchema.parse(
      await query('core.automation.run.settlement', { activityId, startedAt }),
    ),
  findRun: (activityId, id) => find(activityId, 'run', id),
  findRunByPipelineExecution: (activityId, id) =>
    find(activityId, 'pipeline', id),
};

let servedPasses = 0;
export const serveAutomationDuePasses: typeof Store.serveAutomationDuePasses = (
  pass,
) => {
  const served = (servedPasses += 1);
  if (!pass) return;
  void readAutomationState()
    .then(async ({ revision, state }) => {
      const activityIds = (state?.activities ?? []).flatMap((row) =>
        typeof row === 'object' &&
        row !== null &&
        'id' in row &&
        typeof row.id === 'string'
          ? [row.id]
          : [],
      );
      if (activityIds.length > 0 && served === servedPasses)
        await pass({ activityIds, revision });
    })
    .catch((error: unknown): void => {
      reportMainAppError(error, { source: 'automation.due_check' });
    });
};

export async function endRunsNotLive(
  liveOf: () => readonly string[],
): Promise<string[]> {
  const { state } = await readAutomationState();
  const stale = staleRunCandidates(state?.recentRuns ?? [], Date.now());
  if (stale.length === 0) return [];
  const live = liveOf();
  const ended = stale.filter((run) => !live.includes(run.id));
  for (const run of ended)
    await instruct('core.automation.run.settle', {
      run: notLiveEnd(run, Date.now()),
    });
  return ended.map((run) => run.id);
}

const manage = async (
  action: string,
  params: Record<string, unknown>,
): Promise<unknown> =>
  AutomationManageResultSchema.parse(
    await (action === 'list' ? query : instruct)(
      `core.automation.manage.${action}`,
      params,
      asManager,
    ),
  ).response;
const ticketed = <T>(
  op: Parameters<typeof withAutomationManageTicket>[0],
  installer: Parameters<typeof withAutomationManageTicket>[1],
  params: (callerTicket: string) => Record<string, unknown>,
  read: (response: unknown) => T,
): Promise<T> =>
  withAutomationManageTicket(op, installer, async (callerTicket) =>
    read(await manage(op, params(callerTicket))),
  );

export const automationManageDaemon: typeof Manage.automationManageDaemon = {
  list: async (request) =>
    readAutomationManageList(await manage('list', { ...request })),
  create: (request, by) =>
    ticketed(
      'create',
      by,
      (callerTicket) => ({
        request: toAutomationManageCreateRequest(request),
        callerTicket,
      }),
      readAutomationManageMutation,
    ),
  delete: (request, by) =>
    ticketed(
      'delete',
      by,
      (ticket) => automationManageDeleteParams(request, ticket),
      readAutomationManageMutation,
    ),
  setEnabled: ({ id, enabled }, by) =>
    ticketed(
      'setEnabled',
      by,
      (callerTicket) => ({ id, enabled, callerTicket }),
      readAutomationManageMutation,
    ),
  update: (request, by) =>
    sendAutomationManageUpdate(request, by, (params) =>
      manage('update', params),
    ),
  runNow: async ({ id }) =>
    readAutomationManageMutation(await manage('runNow', { id })),
  moveSchedule: async (request) =>
    readAutomationManageMove(
      await manage('moveSchedule', automationManageMoveParams(request)),
    ),
  installShared: (request, by) =>
    ticketed(
      'installShared',
      by,
      (ticket) => automationManageInstallSharedParams(request, ticket),
      readAutomationManageInstallShared,
    ),
  installCapabilityPackage: async (request) =>
    readAutomationManageCapabilityPackage(
      await manage(
        'installCapabilityPackage',
        automationManageInstallCapabilityPackageParams(request),
      ),
    ),
  approveSharedPipelineReview: (request, by) =>
    ticketed(
      'approveSharedPipelineReview',
      by,
      (ticket) => automationManageApproveParams(request, ticket),
      readAutomationManageMutation,
    ),
};
export const watchAutomationManageChanges: typeof Manage.watchAutomationManageChanges =
  (onRevision) => {
    let stopped = false;
    let close: (() => void) | null = null;
    void dispatcher()
      .openStream('core.automation.manage.changes', { cursor: null }, asManager)
      .then((handle) => {
        if (stopped) return handle.close();
        close = (): void => handle.close();
        handle.onFrame((frame) => {
          if (frame.kind === 'item')
            onRevision(AutomationManageChangeSchema.parse(frame.item).revision);
        });
      });
    return () => {
      stopped = true;
      close?.();
    };
  };
export const DAEMON_AUTOMATION_MANAGE_PLATFORMS: typeof Manage.DAEMON_AUTOMATION_MANAGE_PLATFORMS =
  { darwin: true, linux: true, win32: true };
