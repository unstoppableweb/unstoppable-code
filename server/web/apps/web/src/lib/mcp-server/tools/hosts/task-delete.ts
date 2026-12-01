import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskDeleteInputSchema,
  hostTaskDeleteResultSchema,
  type HostTaskDeleteInput,
  type HostTaskDeleteResult,
} from '../../host-wire/task-chat';
import { managedTaskDeleteRoute } from '../cloud/cloud-task-delete';
import { connectedTaskDeleteRoute } from '../remote/remote-task-delete';

const metadata = {
  name: 'task_delete',
  title: 'Archive or delete a task',
  description:
    'Archives a task by default, retaining its history. Set archive to false to delete it; reuse the same idempotency key for retries. On a computer connected for agents, only archive is available.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  // Connected hosts archive only (CAN-7446); delete is refused there.
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Deleting tasks',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    // Destructive, so it always asks first, whatever the task confirmation rule.
    class: 'destructive',
    action: 'Archive or delete a task',
    effects: [
      'Archives the task by default or deletes it when archive is false.',
    ],
    targetResolvers: [
      {
        argument: 'taskId',
        resourceKind: 'task',
        resolution: 'server_authoritative',
      },
    ],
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
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'creates, sends and reads tasks on connected hosts',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskDeleteInputSchema,
  output: hostTaskDeleteResultSchema,
} satisfies HostToolSpec<HostTaskDeleteInput, HostTaskDeleteResult>;

const taskDeleteSpec = {
  ...metadata,
  ...managedTaskDeleteRoute,
  ...connectedTaskDeleteRoute,
} satisfies HostToolSpec<HostTaskDeleteInput, HostTaskDeleteResult>;

export const taskDelete = defineHostTool(taskDeleteSpec);
