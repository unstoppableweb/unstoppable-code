import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostProjectGroupListInputSchema,
  hostProjectGroupListResultSchema,
  type HostProjectGroupListInput,
  type HostProjectGroupListResult,
} from '../../host-wire/task-chat';
import { managedProjectGroupListRoute } from '../cloud/cloud-project-group-list';
import { connectedProjectGroupListRoute } from '../remote/remote-project-group-list';

const projectGroupListSpec = {
  name: 'project_group_list',
  title: 'List project groups',
  description:
    'Lists named groups in a project and the task count for each group.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing project groups',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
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
  input: hostProjectGroupListInputSchema,
  output: hostProjectGroupListResultSchema,
  ...managedProjectGroupListRoute,
  ...connectedProjectGroupListRoute,
} satisfies HostToolSpec<HostProjectGroupListInput, HostProjectGroupListResult>;

export const projectGroupList = defineHostTool(projectGroupListSpec);
