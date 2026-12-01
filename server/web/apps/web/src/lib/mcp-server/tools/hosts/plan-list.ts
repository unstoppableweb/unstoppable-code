import {
  hostPlanListInputSchema,
  hostPlanListResultSchema,
  type HostPlanListInput,
  type HostPlanListResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { connectedPlanListRoute } from '../remote/remote-plan-list';

const metadata = {
  name: 'plan_list',
  title: 'List plans',
  description:
    'Lists plans for one repository task. Work Entries have no repository.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Listing plans',
  },
  hostFeatureGates: {
    managed: [],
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
  shippingSlice: 'S7',
  input: hostPlanListInputSchema,
  output: hostPlanListResultSchema,
} satisfies HostToolSpec<HostPlanListInput, HostPlanListResult>;

const planListSpec: HostToolSpec<HostPlanListInput, HostPlanListResult> = {
  ...metadata,
  ...connectedPlanListRoute,
};

export const planList = defineHostTool(planListSpec);
