import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatGetInputSchema,
  hostTaskChatGetResultSchema,
  type HostTaskChatGetInput,
  type HostTaskChatGetResult,
} from '../../host-wire/task-chat';
import { managedTaskChatGetRoute } from '../cloud/cloud-task-chat-get';
import { connectedTaskChatGetRoute } from '../remote/remote-task-chat-get';

const metadata = {
  name: 'task_chat_get',
  title: 'Get a chat',
  description:
    'Returns a chat summary and its queued messages for the named task. A chat outside that task is not found.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading chats',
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
    status: 'pending',
    path: null,
    testCase: null,
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskChatGetInputSchema,
  output: hostTaskChatGetResultSchema,
} satisfies HostToolSpec<HostTaskChatGetInput, HostTaskChatGetResult>;

const taskChatGetSpec = {
  ...metadata,
  ...managedTaskChatGetRoute,
  ...connectedTaskChatGetRoute,
} satisfies HostToolSpec<HostTaskChatGetInput, HostTaskChatGetResult>;

export const taskChatGet = defineHostTool(taskChatGetSpec);
