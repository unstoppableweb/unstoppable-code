import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatListInputSchema,
  hostTaskChatListResultSchema,
  type HostTaskChatListInput,
  type HostTaskChatListResult,
} from '../../host-wire/task-chat';
import { managedTaskChatListRoute } from '../cloud/cloud-task-chat-list';
import { connectedTaskChatListRoute } from '../remote/remote-task-chat-list';

const metadata = {
  name: 'task_chat_list',
  title: 'List chats',
  description:
    'Lists chats in a task. Use lifecycle to include archived chats; cursor pages stay bound to the task and lifecycle filter.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing chats',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 50,
    cursorType: 'UUID',
  },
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
  input: hostTaskChatListInputSchema,
  output: hostTaskChatListResultSchema,
} satisfies HostToolSpec<HostTaskChatListInput, HostTaskChatListResult>;

const taskChatListSpec = {
  ...metadata,
  ...managedTaskChatListRoute,
  ...connectedTaskChatListRoute,
} satisfies HostToolSpec<HostTaskChatListInput, HostTaskChatListResult>;

export const taskChatList = defineHostTool(taskChatListSpec);
