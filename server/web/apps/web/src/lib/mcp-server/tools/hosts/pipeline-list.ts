import {
  hostPipelineListInputSchema,
  hostPipelineListResultSchema,
  type HostPipelineListInput,
  type HostPipelineListResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { managedPipelineListRoute } from '../cloud/cloud-pipeline-list';
import { connectedPipelineListRoute } from '../remote/remote-pipeline-list';

const metadata = {
  name: 'pipeline_list',
  title: 'List pipelines',
  description:
    "Lists pipelines for one project or repository task. Task scope requires a repository task; Work Entries have no repository. On linux-managed, lists the pipelines of an owner's runs, newest run first: omit projectId and taskId, and name the owner with organizationId (Personal when omitted). A pipeline can appear on more than one page.",
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing pipelines',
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
  shippingSlice: 'S7',
  input: hostPipelineListInputSchema,
  output: hostPipelineListResultSchema,
} satisfies HostToolSpec<HostPipelineListInput, HostPipelineListResult>;

const pipelineListSpec: HostToolSpec<
  HostPipelineListInput,
  HostPipelineListResult
> = {
  ...metadata,
  ...managedPipelineListRoute,
  ...connectedPipelineListRoute,
};

export const pipelineList = defineHostTool(pipelineListSpec);
