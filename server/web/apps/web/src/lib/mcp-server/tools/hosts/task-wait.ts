import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskWaitInputSchema,
  hostTaskWaitResultSchema,
  type HostTaskWaitInput,
  type HostTaskWaitResult,
} from '../../host-wire/task-chat';
import { managedTaskWaitRoute } from '../cloud/cloud-task-wait';
import { connectedTaskWaitRoute } from '../remote/remote-task-wait';

const metadata = {
  name: 'task_wait',
  title: 'Wait for task updates',
  description:
    'Waits up to 25 seconds for a task to change, become idle, or have no active agent, according to until.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Waiting for task updates',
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
  input: hostTaskWaitInputSchema,
  output: hostTaskWaitResultSchema,
} satisfies HostToolSpec<HostTaskWaitInput, HostTaskWaitResult>;

const taskWaitSpec = {
  ...metadata,
  ...managedTaskWaitRoute,
  ...connectedTaskWaitRoute,
} satisfies HostToolSpec<HostTaskWaitInput, HostTaskWaitResult>;

export const taskWait = defineHostTool(taskWaitSpec);
