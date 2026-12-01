import {
  hostTaskPullRequestGetInputSchema,
  hostTaskPullRequestGetResultSchema,
  type HostTaskPullRequestGetInput,
  type HostTaskPullRequestGetResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { connectedTaskPullRequestGetRoute } from '../remote/remote-task-pull-request-get';

const metadata = {
  name: 'task_pull_request_get',
  title: 'Read task pull request',
  description:
    'Shows pull request status for one repository task. Work Entries have no repository.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Reading pull requests',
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
  input: hostTaskPullRequestGetInputSchema,
  output: hostTaskPullRequestGetResultSchema,
} satisfies HostToolSpec<
  HostTaskPullRequestGetInput,
  HostTaskPullRequestGetResult
>;

const taskPullRequestGetSpec: HostToolSpec<
  HostTaskPullRequestGetInput,
  HostTaskPullRequestGetResult
> = {
  ...metadata,
  ...connectedTaskPullRequestGetRoute,
};

export const taskPullRequestGet = defineHostTool(taskPullRequestGetSpec);
