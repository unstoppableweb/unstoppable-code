import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatUpdateInputSchema,
  hostTaskChatUpdateResultSchema,
  hostTaskChatUpdateResultSchemaForInput,
  type HostTaskChatUpdateInput,
  type HostTaskChatUpdateResult,
} from '../../host-wire/task-chat';
import { connectedTaskChatUpdateRoute } from '../remote/remote-task-chat-update';
import { managedTaskChatUpdateRoute } from '../cloud/cloud-task-chat-update';
import { withInputBoundHostOutput } from './input-bound-route';

const metadata = {
  name: 'task_chat_update',
  title: 'Update chat settings',
  description:
    'Changes supported settings for a chat and reports the outcome for each requested setting.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Updating chat settings',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'task',
    action: 'Update chat settings',
    effects: ['Changes settings for the selected chat.'],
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
    testCase: 'lists exactly the callable phase 05 Tasks tools',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskChatUpdateInputSchema,
  output: hostTaskChatUpdateResultSchema,
} satisfies HostToolSpec<HostTaskChatUpdateInput, HostTaskChatUpdateResult>;

const taskChatUpdateRoutes = withInputBoundHostOutput(
  {
    ...managedTaskChatUpdateRoute,
    ...connectedTaskChatUpdateRoute,
  },
  hostTaskChatUpdateResultSchemaForInput,
);

export const taskChatUpdate = defineHostTool({
  ...metadata,
  ...taskChatUpdateRoutes,
});
