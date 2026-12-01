import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskGetInputSchema,
  hostTaskGetResultSchema,
  type HostTaskGetInput,
  type HostTaskGetResult,
} from '../../host-wire/task-chat';
import { managedTaskGetRoute } from '../cloud/cloud-task-get';
import { connectedTaskGetRoute } from '../remote/remote-task-get';

const metadata = {
  name: 'task_get',
  title: 'Get a task',
  description:
    'Returns a task summary and up to 50 chat summaries. Use task_chat_list to browse chats or task_chat_get for chat details.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading tasks',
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
  input: hostTaskGetInputSchema,
  output: hostTaskGetResultSchema,
} satisfies HostToolSpec<HostTaskGetInput, HostTaskGetResult>;

const taskGetSpec = {
  ...metadata,
  ...managedTaskGetRoute,
  ...connectedTaskGetRoute,
} satisfies HostToolSpec<HostTaskGetInput, HostTaskGetResult>;

export const taskGet = defineHostTool(taskGetSpec);
