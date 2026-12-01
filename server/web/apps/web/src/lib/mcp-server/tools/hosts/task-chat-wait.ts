import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatWaitInputSchema,
  hostTaskChatWaitResultSchema,
  type HostTaskChatWaitInput,
  type HostTaskChatWaitResult,
} from '../../host-wire/task-chat';
import { managedTaskChatWaitRoute } from '../cloud/cloud-task-chat-wait';
import { connectedTaskChatWaitRoute } from '../remote/remote-task-chat-wait';

const metadata = {
  name: 'task_chat_wait',
  title: 'Wait for chat updates',
  description:
    'Waits up to 25 seconds for a chat to change, become idle, or have no active agent, according to until.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Waiting for chat updates',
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
  input: hostTaskChatWaitInputSchema,
  output: hostTaskChatWaitResultSchema,
} satisfies HostToolSpec<HostTaskChatWaitInput, HostTaskChatWaitResult>;

const taskChatWaitSpec = {
  ...metadata,
  ...managedTaskChatWaitRoute,
  ...connectedTaskChatWaitRoute,
} satisfies HostToolSpec<HostTaskChatWaitInput, HostTaskChatWaitResult>;

export const taskChatWait = defineHostTool(taskChatWaitSpec);
