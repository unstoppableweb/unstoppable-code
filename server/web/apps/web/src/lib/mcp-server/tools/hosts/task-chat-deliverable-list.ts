import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatDeliverableListInputSchema,
  hostTaskChatDeliverableListResultSchema,
  type HostTaskChatDeliverableListInput,
  type HostTaskChatDeliverableListResult,
} from '../../host-wire/task-chat';
import { managedTaskChatDeliverableListRoute } from '../cloud/cloud-task-chat-deliverable-list';

const metadata = {
  name: 'task_chat_deliverable_list',
  title: 'List chat deliverables',
  description:
    'Lists deliverable metadata for one chat. Use task_chat_deliverable_get to read bounded text content.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Listing deliverables',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: [],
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
    actsOnRemote: false,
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
  shippingSlice: 'S7',
  input: hostTaskChatDeliverableListInputSchema,
  output: hostTaskChatDeliverableListResultSchema,
} satisfies HostToolSpec<
  HostTaskChatDeliverableListInput,
  HostTaskChatDeliverableListResult
>;

const taskChatDeliverableListSpec = {
  ...metadata,
  ...managedTaskChatDeliverableListRoute,
} satisfies HostToolSpec<
  HostTaskChatDeliverableListInput,
  HostTaskChatDeliverableListResult
>;

export const taskChatDeliverableList = defineHostTool(
  taskChatDeliverableListSpec,
);
