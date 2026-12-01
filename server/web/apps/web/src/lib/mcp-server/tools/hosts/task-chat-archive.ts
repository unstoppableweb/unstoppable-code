import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatArchiveInputSchema,
  hostTaskChatArchiveResultSchema,
  type HostTaskChatArchiveInput,
  type HostTaskChatArchiveResult,
} from '../../host-wire/task-chat';
import { managedTaskChatArchiveRoute } from '../cloud/cloud-task-chat-archive';
import { connectedTaskChatArchiveRoute } from '../remote/remote-task-chat-archive';

const metadata = {
  name: 'task_chat_archive',
  title: 'Archive a chat',
  description:
    'Archives a chat while retaining the task. A chat that owns a cowork task cannot be archived directly; use task_delete for that task.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Archiving chats',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'task',
    action: 'Archive a chat',
    effects: ['Archives the selected chat while retaining its task.'],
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
  input: hostTaskChatArchiveInputSchema,
  output: hostTaskChatArchiveResultSchema,
} satisfies HostToolSpec<HostTaskChatArchiveInput, HostTaskChatArchiveResult>;

const taskChatArchiveSpec = {
  ...metadata,
  ...managedTaskChatArchiveRoute,
  ...connectedTaskChatArchiveRoute,
} satisfies HostToolSpec<HostTaskChatArchiveInput, HostTaskChatArchiveResult>;

export const taskChatArchive = defineHostTool(taskChatArchiveSpec);
