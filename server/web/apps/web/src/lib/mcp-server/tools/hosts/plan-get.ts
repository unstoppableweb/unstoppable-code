import {
  hostPlanGetInputSchema,
  hostPlanGetResultSchema,
  type HostPlanGetInput,
  type HostPlanGetResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { connectedPlanGetRoute } from '../remote/remote-plan-get';

const metadata = {
  name: 'plan_get',
  title: 'Read a plan',
  description:
    'Reads a plan for one repository task. Work Entries have no repository.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Reading plans',
  },
  hostFeatureGates: {
    managed: [],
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
  shippingSlice: 'S7',
  input: hostPlanGetInputSchema,
  output: hostPlanGetResultSchema,
} satisfies HostToolSpec<HostPlanGetInput, HostPlanGetResult>;

const planGetSpec: HostToolSpec<HostPlanGetInput, HostPlanGetResult> = {
  ...metadata,
  ...connectedPlanGetRoute,
};

export const planGet = defineHostTool(planGetSpec);
