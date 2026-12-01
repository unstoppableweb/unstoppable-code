import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskChatDeliverableGetInputSchema,
  hostTaskChatDeliverableGetResultSchema,
  type HostTaskChatDeliverableGetInput,
  type HostTaskChatDeliverableGetResult,
} from '../../host-wire/task-chat';
import { managedTaskChatDeliverableGetRoute } from '../cloud/cloud-task-chat-deliverable-get';

const metadata = {
  name: 'task_chat_deliverable_get',
  title: 'Read a chat deliverable',
  description:
    'Reads up to maxBytes of UTF-8 text from a deliverable. Binary or non-text content is identified without returning its bytes.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Reading deliverables',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: [],
  },
  requiredHostCapability: null,
  paging: null,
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
  input: hostTaskChatDeliverableGetInputSchema,
  output: hostTaskChatDeliverableGetResultSchema,
} satisfies HostToolSpec<
  HostTaskChatDeliverableGetInput,
  HostTaskChatDeliverableGetResult
>;

const taskChatDeliverableGetSpec = {
  ...metadata,
  ...managedTaskChatDeliverableGetRoute,
} satisfies HostToolSpec<
  HostTaskChatDeliverableGetInput,
  HostTaskChatDeliverableGetResult
>;

export const taskChatDeliverableGet = defineHostTool(
  taskChatDeliverableGetSpec,
);
