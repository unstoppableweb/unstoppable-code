import {
  defineHostTool,
  type HostToolSpec,
  type ManagedHostRoute,
} from '../../host-tool';
import {
  hostTaskHookListInputSchema,
  hostTaskHookListResultSchema,
  hostTaskHookListResultSchemaForInput,
  type HostTaskHookListInput,
  type HostTaskHookListResult,
} from '../../host-wire/task-chat';
import { toolError } from '../../tool-errors';
import { resolveCloudTask } from '../cloud/task-identities';
import { connectedTaskHookListRoute } from '../remote/remote-task-hook-list';
import { withInputBoundHostOutput } from './input-bound-route';

const metadata = {
  name: 'task_hook_list',
  title: 'List task hooks',
  description: 'Lists the hooks associated with a task and their pause state.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing task hooks',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'lists exactly the callable phase 05 Tasks tools',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskHookListInputSchema,
  output: hostTaskHookListResultSchema,
} satisfies HostToolSpec<HostTaskHookListInput, HostTaskHookListResult>;

const managedTaskHookListRoute: ManagedHostRoute<
  HostTaskHookListInput,
  HostTaskHookListResult
> = {
  managed: async (input, context) => {
    try {
      const target = await resolveCloudTask(context, input, {
        includeArchived: true,
      });
      if (!target.ok) return target;
      return {
        ok: true,
        output: { host: 'linux-managed', hooks: [] },
        text: 'Loaded task hooks.',
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'Task hooks could not be loaded.'),
      };
    }
  },
};

const taskHookListRoutes = withInputBoundHostOutput(
  {
    ...managedTaskHookListRoute,
    ...connectedTaskHookListRoute,
  },
  hostTaskHookListResultSchemaForInput,
);

export const taskHookList = defineHostTool({
  ...metadata,
  ...taskHookListRoutes,
});
