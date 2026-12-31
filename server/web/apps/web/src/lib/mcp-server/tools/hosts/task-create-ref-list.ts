import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskCreateRefListInputSchema,
  hostTaskCreateRefListResultSchema,
  type HostTaskCreateRefListInput,
  type HostTaskCreateRefListResult,
} from '../../host-wire/task-chat';
import { managedTaskCreateRefListRoute } from '../cloud/cloud-task-create-ref-list';
import { connectedTaskCreateRefListRoute } from '../remote/remote-task-create-ref-list';

const taskCreateRefListSpec = {
  name: 'task_create_ref_list',
  title: 'List task creation references',
  description:
    'Lists branches and open pull requests that can be used when creating a task. Cowork projects return no references.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing task references',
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
    status: 'pending',
    path: null,
    testCase: null,
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskCreateRefListInputSchema,
  output: hostTaskCreateRefListResultSchema,
  ...managedTaskCreateRefListRoute,
  ...connectedTaskCreateRefListRoute,
} satisfies HostToolSpec<
  HostTaskCreateRefListInput,
  HostTaskCreateRefListResult
>;

export const taskCreateRefList = defineHostTool(taskCreateRefListSpec);
