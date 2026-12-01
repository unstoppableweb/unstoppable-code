import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatSendInputSchema,
  hostTaskChatSendResultSchema,
  type HostTaskChatSendInput,
  type HostTaskChatSendResult,
} from '../../host-wire/task-chat';
import { managedTaskChatSendRoute } from '../cloud/cloud-task-chat-send';
import { connectedTaskChatSendRoute } from '../remote/remote-task-chat-send';

const metadata = {
  name: 'task_chat_send',
  title: 'Send a chat message',
  description:
    'Sends text to a chat using queue, steer, or interrupt delivery. A refused steer remains queued; some hosts do not support planMode true. Reuse the same idempotency key for retries.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Sending chat messages',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Send a chat message',
    effects: ['Adds the message to the selected chat.'],
    targetResolvers: [
      {
        argument: 'taskId',
        resourceKind: 'task',
        resolution: 'server_authoritative',
      },
      {
        argument: 'chatId',
        resourceKind: 'chat',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: true,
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
    testCase: 'creates, sends and reads tasks on connected hosts',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskChatSendInputSchema,
  output: hostTaskChatSendResultSchema,
} satisfies HostToolSpec<HostTaskChatSendInput, HostTaskChatSendResult>;

const taskChatSendSpec = {
  ...metadata,
  ...managedTaskChatSendRoute,
  ...connectedTaskChatSendRoute,
} satisfies HostToolSpec<HostTaskChatSendInput, HostTaskChatSendResult>;

export const taskChatSend = defineHostTool(taskChatSendSpec);
