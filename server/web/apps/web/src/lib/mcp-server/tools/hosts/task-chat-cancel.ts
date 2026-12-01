import { REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN } from '@canopy/protocol/remote-control/shell';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatCancelInputSchema,
  hostTaskChatCancelResultSchema,
  type HostTaskChatCancelInput,
  type HostTaskChatCancelResult,
} from '../../host-wire/task-chat';
import { managedTaskChatCancelRoute } from '../cloud/cloud-task-chat-cancel';
import { connectedTaskChatCancelRoute } from '../remote/remote-task-chat-cancel';

const metadata = {
  name: 'task_chat_cancel',
  title: 'Stop a chat turn',
  description:
    'Requests a stop for one chat turn. The turn may continue until it acknowledges the request; reuse the same idempotency key for retries.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Stopping chat turns',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: REMOTE_CONTROL_CAPABILITY_CHAT_CANCEL_TURN,
  paging: null,
  confirmation: {
    class: 'task',
    action: 'Request a stop for a chat turn',
    effects: ['Requests a stop for this exact turn.'],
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
        argument: 'turnId',
        resourceKind: 'turn',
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
  input: hostTaskChatCancelInputSchema,
  output: hostTaskChatCancelResultSchema,
} satisfies HostToolSpec<HostTaskChatCancelInput, HostTaskChatCancelResult>;

const taskChatCancelSpec = {
  ...metadata,
  ...managedTaskChatCancelRoute,
  ...connectedTaskChatCancelRoute,
} satisfies HostToolSpec<HostTaskChatCancelInput, HostTaskChatCancelResult>;

export const taskChatCancel = defineHostTool(taskChatCancelSpec);
