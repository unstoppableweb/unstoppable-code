import {
  hostTaskDiffGetInputSchema,
  hostTaskDiffGetResultSchema,
  type HostTaskDiffGetInput,
  type HostTaskDiffGetResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { connectedTaskDiffGetRoute } from '../remote/remote-task-diff-get';

const metadata = {
  name: 'task_diff_get',
  title: 'Read task changes',
  description:
    'Returns changed files and a patch for one repository task. Work Entries have no repository.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Reading task changes',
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
  input: hostTaskDiffGetInputSchema,
  output: hostTaskDiffGetResultSchema,
} satisfies HostToolSpec<HostTaskDiffGetInput, HostTaskDiffGetResult>;

const taskDiffGetSpec: HostToolSpec<
  HostTaskDiffGetInput,
  HostTaskDiffGetResult
> = {
  ...metadata,
  ...connectedTaskDiffGetRoute,
};

export const taskDiffGet = defineHostTool(taskDiffGetSpec);
