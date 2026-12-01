import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatPluginsListInputSchema,
  hostTaskChatPluginsListResultSchema,
  type HostTaskChatPluginsListInput,
  type HostTaskChatPluginsListResult,
} from '../../host-wire/task-chat';
import { managedTaskChatPluginsListRoute } from '../cloud/cloud-task-chat-plugins-list';
import { connectedTaskChatPluginsListRoute } from '../remote/remote-task-chat-plugins-list';

const taskChatPluginsListSpec = {
  name: 'task_chat_plugins_list',
  title: 'List chat capabilities',
  description:
    'Lists the selectable capabilities and their current status for a chat.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing chat capabilities',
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
  input: hostTaskChatPluginsListInputSchema,
  output: hostTaskChatPluginsListResultSchema,
  ...managedTaskChatPluginsListRoute,
  ...connectedTaskChatPluginsListRoute,
} satisfies HostToolSpec<
  HostTaskChatPluginsListInput,
  HostTaskChatPluginsListResult
>;

export const taskChatPluginsList = defineHostTool(taskChatPluginsListSpec);
