import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatQueueUpdateInputSchema,
  hostTaskChatQueueUpdateResultSchema,
  type HostTaskChatQueueUpdateInput,
  type HostTaskChatQueueUpdateResult,
} from '../../host-wire/task-chat';
import { managedTaskChatQueueUpdateRoute } from '../cloud/cloud-task-chat-queue-update';
import { connectedTaskChatQueueUpdateRoute } from '../remote/remote-task-chat-queue-update';

const metadata = {
  name: 'task_chat_queue_update',
  title: 'Update a queued chat message',
  description:
    'Steers, interrupts, cancels, or edits a queued message in the selected chat. Editing requires replacement text.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Updating queued messages',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Update a queued chat message',
    effects: ['Changes the selected queued message.'],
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
        argument: 'queuedMessageId',
        resourceKind: 'queued_message',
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
  input: hostTaskChatQueueUpdateInputSchema,
  output: hostTaskChatQueueUpdateResultSchema,
} satisfies HostToolSpec<
  HostTaskChatQueueUpdateInput,
  HostTaskChatQueueUpdateResult
>;

const taskChatQueueUpdateSpec = {
  ...metadata,
  ...managedTaskChatQueueUpdateRoute,
  ...connectedTaskChatQueueUpdateRoute,
} satisfies HostToolSpec<
  HostTaskChatQueueUpdateInput,
  HostTaskChatQueueUpdateResult
>;

export const taskChatQueueUpdate = defineHostTool(taskChatQueueUpdateSpec);
