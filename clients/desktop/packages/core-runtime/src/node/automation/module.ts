import {
  CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
  CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { AutomationStore } from './store';
import {
  createAutomationManageHandlers,
  type AutomationManageHost,
} from './manage';
import type { FlushAutomationDirectory } from './backup';
import {
  AutomationScheduler,
  type AutomationSchedulerHost,
  type AutomationSchedulerOptions,
} from './scheduler';

/** No owner channel to reach the Automations page's owner host on. */
const noManageHost: AutomationManageHost = {
  raise: () =>
    Promise.reject(
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This core does not serve the Automations page.',
        retry: { kind: 'never' },
      }),
    ),
};

/**
 * With `scheduler`, the module also runs the automation clock (CAN-9910 A1)
 * from start to stop. Without it (no owner channel to run on), nothing fires.
 * With `manage`, it serves the Automations page (`core.automation.manage.*`,
 * CAN-9910 W611, and its installs and review approvals, W622) against this
 * store; without it those answer
 * `capability_unavailable`.
 */
export function createAutomationStoreModule(
  dataRoot: string,
  flush: FlushAutomationDirectory,
  flushRequiresWriteHandle: boolean,
  scheduler?: {
    host: AutomationSchedulerHost;
    options?: AutomationSchedulerOptions;
  },
  manageHost?: AutomationManageHost,
): RuntimeModule {
  const store = new AutomationStore(dataRoot, flush, flushRequiresWriteHandle);
  const clock =
    scheduler &&
    new AutomationScheduler(store, scheduler.host, scheduler.options);
  const manage = createAutomationManageHandlers(
    store,
    manageHost ?? noManageHost,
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
      // `core.automation.run.list` has one owner, the read-only
      // `core.automation.runs` module (apps/core-daemon/src/automation-runs.ts).
      queries: {
        ...CORE_AUTOMATION_STORE_QUERY_DEFINITIONS,
        ...CORE_AUTOMATION_MANAGE_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_AUTOMATION_STORE_INSTRUCTION_DEFINITIONS,
        ...CORE_AUTOMATION_MANAGE_INSTRUCTION_DEFINITIONS,
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.automation.state.get': (_, ctx) => store.get(ctx.signal),
        'core.automation.run.settlement': ({ activityId, startedAt }, ctx) =>
          store.settlement(activityId, startedAt, ctx.signal),
        'core.automation.run.find': (params, ctx) =>
          store.find(params, ctx.signal),
        'core.automation.manage.list': (params, ctx) =>
          manage.list(params, ctx.signal),
      },
      instructions: {
        'core.automation.create': (params, ctx) =>
          store.commit(params, ctx.signal, {
            kind: 'create',
            activityId: params.activityId,
          }),
        'core.automation.update': (params, ctx) =>
          store.commit(params, ctx.signal, {
            kind: 'update',
            activityId: params.activityId,
          }),
        'core.automation.delete': (params, ctx) =>
          store.commit(params, ctx.signal, {
            kind: 'delete',
            activityId: params.activityId,
          }),
        'core.automation.state.commit': (params, ctx) =>
          store.commit(params, ctx.signal),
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
          manage.create(params, ctx.signal),
        'core.automation.manage.delete': (params, ctx) =>
          manage.delete(params, ctx.signal),
        'core.automation.manage.runNow': (params, ctx) =>
          manage.runNow(params, ctx.signal),
        'core.automation.manage.moveSchedule': (params, ctx) =>
          manage.moveSchedule(params, ctx.signal),
        'core.automation.manage.installShared': (params, ctx) =>
          manage.installShared(params, ctx.signal),
        'core.automation.manage.installCapabilityPackage': (params, ctx) =>
          manage.installCapabilityPackage(params, ctx.signal),
        'core.automation.manage.approveSharedPipelineReview': (params, ctx) =>
          manage.approveSharedPipelineReview(params, ctx.signal),
      },
      streams: {},
    },
  });
}

export { restoreAutomationBackup } from './backup';
export type {
  AutomationSchedulerHost,
  AutomationSchedulerOptions,
} from './scheduler';
export type {
  AutomationManageHost,
  AutomationManageOwnerRequest,
} from './manage';
