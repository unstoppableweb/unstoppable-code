import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { createAutomationStoreModule } from '@canopy/core-runtime/node/automation/module';
import { createCoreAutomationRunListHandlers } from '@canopy/core-runtime/node/automation/run-list';
import {
  notLiveEnd,
  staleRunCandidates,
} from '@canopy/core-runtime/node/automation/settlement';
import {
  AUTOMATION_MANAGE_GRANT,
  AUTOMATION_STORE_GRANT,
  AUTOMATION_GRANTS,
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
  toAutomationManageCreateRequest,
  withAutomationManageTicket,
} from '../../automations/automation-manage-route-core';

// The in-process dispatcher always reaches the store; nothing throws this.
export class AutomationStoreNotSent extends CanopyOperationError {}

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'desktop',
  clientInstanceId: 'electron-main:automation-store',
  interfaceKind: 'desktop',
  grants: [AUTOMATION_STORE_GRANT, AUTOMATION_GRANTS.read],
};
/**
 * CAN-8505: the store calls still running, shared by every module registry
 * in the test file, so a teardown can wait for the archive writes under its
 * data directory before removing it.
 */
export const AUTOMATION_DAEMON_CALLS = Symbol.for(
  'canopy.test.automation-daemon.calls',
);
interface AutomationDaemonCalls {
  /** Each store call still running, with the operation it sent. */
  running: Map<Promise<unknown>, string>;
  started: number;
}
function calls(): AutomationDaemonCalls {
  const existing: unknown = Reflect.get(globalThis, AUTOMATION_DAEMON_CALLS);
  if (existing) return existing as AutomationDaemonCalls;
  const created: AutomationDaemonCalls = { running: new Map(), started: 0 };
  Reflect.set(globalThis, AUTOMATION_DAEMON_CALLS, created);
  return created;
}
function tracked<T>(operation: string, call: Promise<T>): Promise<T> {
  const state = calls();
  const settled = call.then(
    () => undefined,
    () => undefined,
  );
  state.started += 1;
  state.running.set(settled, operation);
  void settled.finally(() => state.running.delete(settled));
  return call;
}
function trackedDispatcher(d: CanopyDispatcher): CanopyDispatcher {
  const query = d.query.bind(d);
  const instruction = d.instruction.bind(d);
  return {
    ...d,
    query: (...args: Parameters<typeof query>) =>
      tracked(args[0], query(...args)),
    instruction: (...args: Parameters<typeof instruction>) =>
      tracked(args[0], instruction(...args)),
  };
}

const manageCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'desktop',
  clientInstanceId: 'electron-main:automation-manage',
  interfaceKind: 'desktop',
  grants: [AUTOMATION_MANAGE_GRANT],
};

/**
 * CAN-9910 (W611): the owner main serves for the Automations page. The
 * daemon's own handlers raise it here, through the owner request and result
 * schemas the stream carries, as core-daemon's owner channel would.
 */
let manageOwner: Parameters<typeof Store.serveAutomationManage>[0] = null;
export const serveAutomationManage: typeof Store.serveAutomationManage = (
  owner,
) => {
  manageOwner = owner;
};

const dispatchers = new Map<string, CanopyDispatcher>();
function dispatcher(): CanopyDispatcher {
  const root = getDataDir();
  let d = dispatchers.get(root);
  if (!d) {
    // The daemon composes the store and the run history read as two modules.
    const module = createAutomationStoreModule(
      root,
      flushDirectory,
      process.platform === 'win32',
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
    d = createCanopyDispatcher({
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
    d = trackedDispatcher(d);
    dispatchers.set(root, d);
  }
  return d;
}

export const listAutomationRunsInDaemon: typeof Runs.listAutomationRunsInDaemon =
  async (params) =>
    CoreAutomationRunListResultSchema.parse(
      await dispatcher().query('core.automation.run.list', params, { caller }),
    );
export const readAutomationState: typeof Store.readAutomationState = async () =>
  AutomationStateResultSchema.parse(
    await dispatcher().query('core.automation.state.get', {}, { caller }),
  );
export const commitAutomationState: typeof Store.commitAutomationState = async (
  params,
  edit,
) =>
  AutomationCommitResultSchema.parse(
    await dispatcher().instruction(
      edit ? `core.automation.${edit.kind}` : 'core.automation.state.commit',
      edit ? { ...params, activityId: edit.activityId } : params,
      {
        caller,
      },
    ),
  );
export const migrateAutomationRuns: typeof Store.migrateAutomationRuns =
  async () => {
    await dispatcher().instruction(
      'core.automation.run.migrate',
      {},
      { caller },
    );
  };
async function find(
  activityId: string,
  kind: 'run' | 'pipeline',
  id: string,
): Promise<z.output<typeof CoreAutomationRunRecordSchema> | null> {
  return z
    .strictObject({ run: CoreAutomationRunRecordSchema.nullable() })
    .parse(
      await dispatcher().query(
        'core.automation.run.find',
        { activityId, by: { kind, id } },
        { caller },
      ),
    ).run;
}
export const settleAutomationRun: typeof Store.settleAutomationRun = async (
  params,
) =>
  AutomationRunSettledSchema.parse(
    await dispatcher().instruction(
      'core.automation.run.settle',
      JSON.parse(JSON.stringify(params)),
      { caller },
    ),
  );
export const automationArchive: typeof Store.automationArchive = {
  waitForPendingWrites: () => Promise.resolve(),
  async appendRun(run) {
    await dispatcher().instruction(
      'core.automation.run.append',
      JSON.parse(JSON.stringify({ run })),
      { caller },
    );
  },
  async deleteActivityArchive(activityId) {
    await dispatcher().instruction(
      'core.automation.run.delete',
      { activityId },
      { caller },
    );
  },
  async pruneAll(retentionDays) {
    await dispatcher().instruction(
      'core.automation.run.prune',
      { retentionDays },
      { caller },
    );
  },
  async settlement(activityId, startedAt) {
    return AutomationSettlementSchema.parse(
      await dispatcher().query(
        'core.automation.run.settlement',
        { activityId, startedAt },
        { caller },
      ),
    );
  },
  findRun: (activityId, id) => find(activityId, 'run', id),
  findRunByPipelineExecution: (activityId, id) =>
    find(activityId, 'pipeline', id),
};

/**
 * Stands in for core-daemon's clock (CAN-9910 A1): when a desktop attaches,
 * the clock asks it for one due pass over its schedules; main's pass decides
 * what is due. Tests drive later passes themselves.
 */
let servedPasses = 0;
let servedPass: Parameters<typeof Store.serveAutomationDuePasses>[0] = null;
export const serveAutomationDuePasses: typeof Store.serveAutomationDuePasses = (
  pass,
) => {
  // A stop (null) ends the ask of the registration before it.
  const served = (servedPasses += 1);
  servedPass = pass;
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
    .catch(() => undefined);
};

/**
 * CAN-9910 A2-core: one pass of core-daemon's live-run check, as its clock
 * runs it (packages/core-runtime/src/node/automation/scheduler.ts): main
 * names the runs it holds, and each other run still running ends.
 */
export async function endRunsNotLive(
  /** Main's live runs when no scheduler serves the pass (not started). */
  liveOf?: () => readonly string[],
  now = Date.now(),
): Promise<string[]> {
  const pass = servedPass;
  const { state } = await readAutomationState();
  const stale = staleRunCandidates(state?.recentRuns ?? [], now);
  if (stale.length === 0) return [];
  const live = liveOf
    ? liveOf()
    : pass && (await pass({ activityIds: [], revision: null })).live;
  if (!live) return [];
  const ended: string[] = [];
  for (const run of stale) {
    if (live.includes(run.id)) continue;
    await dispatcher().instruction(
      'core.automation.run.settle',
      { run: notLiveEnd(run, Date.now()) },
      { caller },
    );
    ended.push(run.id);
  }
  return ended;
}

async function manage(
  operation: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const result =
    operation === 'core.automation.manage.list'
      ? await dispatcher().query(operation, params, { caller: manageCaller })
      : await dispatcher().instruction(operation, params, {
          caller: manageCaller,
        });
  return AutomationManageResultSchema.parse(result).response;
}

/** The Automations page's route, served in process by the daemon's handlers. */
export const automationManageDaemon: typeof Manage.automationManageDaemon = {
  async list(request) {
    return readAutomationManageList(
      await manage('core.automation.manage.list', { ...request }),
    );
  },
  create(request, caller) {
    return withAutomationManageTicket('create', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await manage('core.automation.manage.create', {
          request: toAutomationManageCreateRequest(request),
          callerTicket,
        }),
      ),
    );
  },
  delete(request, caller) {
    return withAutomationManageTicket('delete', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await manage(
          'core.automation.manage.delete',
          automationManageDeleteParams(request, callerTicket),
        ),
      ),
    );
  },
  async runNow(request) {
    return readAutomationManageMutation(
      await manage('core.automation.manage.runNow', { id: request.id }),
    );
  },
  async moveSchedule(request) {
    return readAutomationManageMove(
      await manage(
        'core.automation.manage.moveSchedule',
        automationManageMoveParams(request),
      ),
    );
  },
  installShared(request, caller) {
    return withAutomationManageTicket(
      'installShared',
      caller,
      async (callerTicket) =>
        readAutomationManageInstallShared(
          await manage(
            'core.automation.manage.installShared',
            automationManageInstallSharedParams(request, callerTicket),
          ),
        ),
    );
  },
  async installCapabilityPackage(request) {
    return readAutomationManageCapabilityPackage(
      await manage(
        'core.automation.manage.installCapabilityPackage',
        automationManageInstallCapabilityPackageParams(request),
      ),
    );
  },
  approveSharedPipelineReview(request, caller) {
    return withAutomationManageTicket(
      'approveSharedPipelineReview',
      caller,
      async (callerTicket) =>
        readAutomationManageMutation(
          await manage(
            'core.automation.manage.approveSharedPipelineReview',
            automationManageApproveParams(request, callerTicket),
          ),
        ),
    );
  },
};
export const DAEMON_AUTOMATION_MANAGE_PLATFORMS: typeof Manage.DAEMON_AUTOMATION_MANAGE_PLATFORMS =
  { darwin: true, linux: true, win32: true };
