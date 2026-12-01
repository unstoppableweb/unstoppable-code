import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskHookPauseSetInputSchema,
  hostTaskHookPauseSetResultSchema,
  hostTaskHookPauseSetResultSchemaForInput,
  type HostTaskHookPauseSetInput,
  type HostTaskHookPauseSetResult,
} from '../../host-wire/task-chat';
import { connectedTaskHookPauseSetRoute } from '../remote/remote-task-hook-pause-set';
import { withInputBoundHostOutput } from './input-bound-route';

const metadata = {
  name: 'task_hook_pause_set',
  title: 'Pause or resume task hooks',
  description:
    'Pauses or resumes one hook or all hooks associated with a task.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Updating task hooks',
  },
  hostFeatureGates: {
    managed: [],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'task',
    action: 'Pause or resume task hooks',
    effects: ['Pauses or resumes the selected task hooks.'],
    targetResolvers: [
      {
        argument: 'taskId',
        resourceKind: 'task',
        resolution: 'server_authoritative',
      },
    ],
    askFirstFields: [],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'lists exactly the callable phase 05 Tasks tools',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskHookPauseSetInputSchema,
  output: hostTaskHookPauseSetResultSchema,
} satisfies HostToolSpec<HostTaskHookPauseSetInput, HostTaskHookPauseSetResult>;

const taskHookPauseSetRoutes = withInputBoundHostOutput(
  { ...connectedTaskHookPauseSetRoute },
  hostTaskHookPauseSetResultSchemaForInput,
);

export const taskHookPauseSet = defineHostTool({
  ...metadata,
  ...taskHookPauseSetRoutes,
});
