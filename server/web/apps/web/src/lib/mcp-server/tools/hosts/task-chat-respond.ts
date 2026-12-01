import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatRespondInputSchema,
  hostTaskChatRespondResultSchema,
  type HostTaskChatRespondInput,
  type HostTaskChatRespondResult,
} from '../../host-wire/task-chat';
import { managedTaskChatRespondRoute } from '../cloud/cloud-task-chat-respond';
import { connectedTaskChatRespondRoute } from '../remote/remote-task-chat-respond';

const metadata = {
  name: 'task_chat_respond',
  title: 'Answer a chat question',
  description:
    'Answers one pending question in a chat; tool approvals cannot be answered. On linux-managed, interactions containing multiple questions are unavailable; connected hosts can answer one question at a time.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Answering chat questions',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Answer a chat question',
    effects: ['Sends the selected answer to this chat.'],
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
      {
        argument: 'questionId',
        resourceKind: 'question',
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
  input: hostTaskChatRespondInputSchema,
  output: hostTaskChatRespondResultSchema,
} satisfies HostToolSpec<HostTaskChatRespondInput, HostTaskChatRespondResult>;

const taskChatRespondSpec = {
  ...metadata,
  ...managedTaskChatRespondRoute,
  ...connectedTaskChatRespondRoute,
} satisfies HostToolSpec<HostTaskChatRespondInput, HostTaskChatRespondResult>;

export const taskChatRespond = defineHostTool(taskChatRespondSpec);
