import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatCreateInputSchema,
  hostTaskChatCreateResultSchema,
  type HostTaskChatCreateInput,
  type HostTaskChatCreateResult,
} from '../../host-wire/task-chat';
import { managedTaskChatCreateRoute } from '../cloud/cloud-task-chat-create';
import { connectedTaskChatCreateRoute } from '../remote/remote-task-chat-create';

const metadata = {
  name: 'task_chat_create',
  title: 'Create a chat',
  description:
    'Creates a chat in a task and optionally submits its first instruction. Some hosts do not support planMode true. Reuse the same idempotency key to recover the result.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Creating chats',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Create a chat',
    effects: [
      'Creates a chat and submits its first instruction when provided.',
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
  input: hostTaskChatCreateInputSchema,
  output: hostTaskChatCreateResultSchema,
} satisfies HostToolSpec<HostTaskChatCreateInput, HostTaskChatCreateResult>;

const taskChatCreateSpec = {
  ...metadata,
  ...managedTaskChatCreateRoute,
  ...connectedTaskChatCreateRoute,
} satisfies HostToolSpec<HostTaskChatCreateInput, HostTaskChatCreateResult>;

export const taskChatCreate = defineHostTool(taskChatCreateSpec);
