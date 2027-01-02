import {
  CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_MANAGE_STREAM_DEFINITIONS,
  CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
  type AutomationEdit,
  type AutomationManageChange,
  type AutomationStateCommit,
  type AutomationStateResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyHandlerContext,
  CanopyStreamSink,
} from '../../runtime/types';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { type AutomationStore } from './store';
import {
  createAutomationManageHandlers,
  type AutomationManageHost,
  type AutomationManageOwnership,
  type AutomationManagePairing,
  type NoOwnerManage,
  type NoOwnerManageStore,
} from './manage';
import {
  AutomationScheduler,
  type AutomationSchedulerHost,
  type AutomationSchedulerOptions,
} from './scheduler';

const notServed = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This core does not serve the Automations page.',
    retry: { kind: 'never' },
  });

const noManageHost: AutomationManageHost = {
  raise: () => Promise.reject(notServed()),
};

export interface AutomationManageRemoteOptions {
  readonly remoteCaller: (ctx: CanopyHandlerContext) => boolean;
  readonly detached?: NoOwnerManage;
  readonly pairing?: AutomationManagePairing;
  readonly ownership?: AutomationManageOwnership;
  readonly onSelectedContextChange?: (changed: () => void) => () => void;
}

export interface AutomationAppSaves {
  commit<T>(
    saved: Pick<AutomationStateCommit, 'activities' | 'expectedRevision'>,
    read: () => Promise<AutomationStateResult>,
    commit: () => Promise<T>,
  ): Promise<T>;
}

function refuseEndedRemoteSession(
  remote: AutomationManageRemoteOptions | undefined,
  ctx: CanopyHandlerContext,
): void {
  remote?.remoteCaller(ctx);
}

function automationChanges(
  store: AutomationStore,
  served: boolean,
  remote: AutomationManageRemoteOptions | undefined,
): (
  params: unknown,
  ctx: CanopyHandlerContext,
  sink: CanopyStreamSink<AutomationManageChange>,
) => Promise<() => void> {
  return async (_params, ctx, sink) => {
    if (!served) throw notServed();
    refuseEndedRemoteSession(remote, ctx);
    let latest: AutomationManageChange | undefined;
    const emit = (revision: AutomationManageChange['revision']): void => {
      latest = { revision };
      sink.emit(latest);
    };
    const stopStore = store.onChange(emit);
    const stopContext = remote?.onSelectedContextChange?.(() => {
      if (latest !== undefined) sink.emit(latest);
    });
    const unsubscribe = (): void => {
      stopStore();
      stopContext?.();
    };
    const end = (): void => {
      unsubscribe();
      sink.end('cancelled');
    };
    if (ctx.signal.aborted) {
      end();
      return unsubscribe;
    }
    ctx.signal.addEventListener('abort', end, { once: true });
    try {
      const { revision } = await store.get(ctx.signal);
      if (latest === undefined) emit(revision);
    } catch (error) {
      ctx.signal.removeEventListener('abort', end);
      unsubscribe();
      throw error;
    }
    return unsubscribe;
  };
}

export function createAutomationStoreModule(
  store: AutomationStore,
  scheduler?: {
    host: AutomationSchedulerHost;
    options?: AutomationSchedulerOptions;
  },
  manageHost?: AutomationManageHost,
  remote?: AutomationManageRemoteOptions,
  appSaves?: AutomationAppSaves,
): RuntimeModule {
  const appCommit = (
    params: AutomationStateCommit,
    { signal }: CanopyHandlerContext,
    edit?: AutomationEdit,
  ): ReturnType<AutomationStore['commit']> => {
    const commit = (): ReturnType<AutomationStore['commit']> =>
      store.commit(params, signal, edit);
    return appSaves
      ? appSaves.commit(params, () => store.get(signal), commit)
      : commit();
  };
  const clock =
    scheduler &&
    new AutomationScheduler(store, scheduler.host, scheduler.options);
  const detachedStore: NoOwnerManageStore = {
    get: (signal) => store.get(signal),
    commit: (input, signal, edit, admit) =>
      store.commit(input, signal, edit, admit),
    deleteRuns: (activityId, signal) => store.delete(activityId, signal),
    append: (run, signal) => store.append(run, signal),
    settle: (settle, signal) => store.settle(settle, signal),
  };
  const manage = createAutomationManageHandlers(
    store,
    manageHost ?? noManageHost,
    remote && {
      remoteCaller: remote.remoteCaller,
      ...(remote.detached && {
        detached: { host: remote.detached, store: detachedStore },
      }),
      ...(remote.pairing && { pairing: remote.pairing }),
      ...(remote.ownership && { ownership: remote.ownership }),
    },
  );
  return defineRuntimeModule({
    name: 'core.automation.store',
    plane: 'core',
    ...(clock && {
      services: [
        {
          name: 'core.automation.scheduler',
          plane: 'core',
          start: (): void => clock.start(),
          stop: { 3: (): void => clock.stop() },
        },
      ],
    }),
    definitions: {
      queries: {
        ...CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
        ...CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
        ...CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_AUTOMATION_MANAGE_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.automation.state.get': (_, ctx) => store.get(ctx.signal),
        'core.automation.run.settlement': ({ activityId, startedAt }, ctx) =>
          store.settlement(activityId, startedAt, ctx.signal),
        'core.automation.run.find': (params, ctx) =>
          store.find(params, ctx.signal),
        'core.automation.manage.list': (params, ctx) =>
          manage.list(params, ctx),
        'core.automation.manage.workflow.list': (_, ctx) =>
          manage.listWorkflows(ctx),
      },
      instructions: {
        'core.automation.create': (params, ctx) =>
          appCommit(params, ctx, {
            kind: 'create',
            activityId: params.activityId,
          }),
        'core.automation.update': (params, ctx) =>
          appCommit(params, ctx, {
            kind: 'update',
            activityId: params.activityId,
          }),
        'core.automation.delete': (params, ctx) =>
          store.commit(params, ctx.signal, {
            kind: 'delete',
            activityId: params.activityId,
          }),
        'core.automation.state.commit': (params, ctx) => appCommit(params, ctx),
        'core.automation.run.append': async ({ run }, ctx) => {
          await store.append(run, ctx.signal);
          return {};
        },
        'core.automation.run.settle': (params, ctx) =>
          store.settle(params, ctx.signal),
        'core.automation.run.delete': async ({ activityId }, ctx) => {
          await store.delete(activityId, ctx.signal);
          return {};
        },
        'core.automation.run.prune': async ({ retentionDays }, ctx) => {
          await store.prune(retentionDays, ctx.signal);
          return {};
        },
        'core.automation.run.migrate': async (_, ctx) => {
          await store.migrate(ctx.signal);
          return {};
        },
        'core.automation.manage.create': (params, ctx) =>
          manage.create(params, ctx),
        'core.automation.manage.delete': (params, ctx) =>
          manage.delete(params, ctx),
        'core.automation.manage.setEnabled': (params, ctx) =>
          manage.setEnabled(params, ctx),
        'core.automation.manage.update': (params, ctx) =>
          manage.update(params, ctx),
        'core.automation.manage.runNow': (params, ctx) =>
          manage.runNow(params, ctx),
        'core.automation.manage.moveSchedule': (params, ctx) =>
          manage.moveSchedule(params, ctx),
        'core.automation.manage.installShared': (params, ctx) =>
          manage.installShared(params, ctx),
        'core.automation.manage.installCapabilityPackage': (params, ctx) =>
          manage.installCapabilityPackage(params, ctx),
        'core.automation.manage.approveSharedPipelineReview': (params, ctx) =>
          manage.approveSharedPipelineReview(params, ctx),
      },
      streams: {
        'core.automation.manage.changes': automationChanges(
          store,
          manageHost !== undefined,
          remote,
        ),
      },
    },
  });
}

export { restoreAutomationBackup } from './backup';
export { createRefusedByOwnership } from './manage';
export { AutomationStore } from './store';
export {
  listSchedulableWorkflows,
  noSchedulableWorkflows,
  storedWorkflowLibrary,
  type CreateRefusedFor,
  type SchedulableProjects,
} from './schedulable-workflows';
export { scheduleInputs } from '../pipeline/store/schedule-inputs';
export type {
  AutomationSchedulerHost,
  AutomationSchedulerOptions,
} from './scheduler';
export type {
  AutomationManageApproval,
  AutomationManageHost,
  AutomationManageOwnerRequest,
  AutomationManageOwnership,
  AutomationManagePairing,
  AutomationManagePairingAccess,
  AutomationManageViewer,
  AutomationManageWorkflows,
  AdmittedCreate,
  NoOwnerManage,
  NoOwnerManageCall,
  NoOwnerManageStore,
  NoOwnerWorkflowListCall,
  ScheduleOwnership,
} from './manage';
