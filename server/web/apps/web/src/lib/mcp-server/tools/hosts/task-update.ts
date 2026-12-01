import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskUpdateInputSchema,
  hostTaskUpdateResultSchema,
  hostTaskUpdateResultSchemaForInput,
  type HostTaskUpdateInput,
  type HostTaskUpdateResult,
} from '../../host-wire/task-chat';
import { managedTaskUpdateRoute } from '../cloud/cloud-task-update';
import { connectedTaskUpdateRoute } from '../remote/remote-task-update';
import { withInputBoundHostOutput } from './input-bound-route';

const metadata = {
  name: 'task_update',
  title: 'Update a task',
  description:
    'Updates the supplied task fields and reports the outcome for each field. Changing baseBranch requires confirmation.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Updating tasks',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'task',
    action: 'Update a task',
    effects: ['Updates the selected task fields.'],
    targetResolvers: [
      {
        argument: 'taskId',
        resourceKind: 'task',
        resolution: 'server_authoritative',
      },
    ],
    askFirstFields: ['baseBranch'],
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
  input: hostTaskUpdateInputSchema,
  output: hostTaskUpdateResultSchema,
} satisfies HostToolSpec<HostTaskUpdateInput, HostTaskUpdateResult>;

const taskUpdateRoutes = withInputBoundHostOutput(
  {
    ...managedTaskUpdateRoute,
    ...connectedTaskUpdateRoute,
  },
  hostTaskUpdateResultSchemaForInput,
);

export const taskUpdate = defineHostTool({
  ...metadata,
  ...taskUpdateRoutes,
});
