import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatMessagesInputSchema,
  hostTaskChatMessagesResultSchema,
  type HostTaskChatMessagesInput,
  type HostTaskChatMessagesResult,
} from '../../host-wire/task-chat';
import { managedTaskChatMessagesRoute } from '../cloud/cloud-task-chat-messages';
import { connectedTaskChatMessagesRoute } from '../remote/remote-task-chat-messages';

const metadata = {
  name: 'task_chat_messages',
  title: 'List chat messages',
  description:
    'Lists messages and summarized tool calls in a chat. Cursor pages stay bound to the named task and chat.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading chat messages',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 100,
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
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'lists exactly the callable phase 05 Tasks tools',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskChatMessagesInputSchema,
  output: hostTaskChatMessagesResultSchema,
} satisfies HostToolSpec<HostTaskChatMessagesInput, HostTaskChatMessagesResult>;

const taskChatMessagesSpec = {
  ...metadata,
  ...managedTaskChatMessagesRoute,
  ...connectedTaskChatMessagesRoute,
} satisfies HostToolSpec<HostTaskChatMessagesInput, HostTaskChatMessagesResult>;

export const taskChatMessages = defineHostTool(taskChatMessagesSpec);
