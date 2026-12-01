import {
  hostPipelineRunGetInputSchema,
  hostPipelineRunGetResultSchema,
  type HostPipelineRunGetInput,
  type HostPipelineRunGetResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { managedPipelineRunGetRoute } from '../cloud/cloud-pipeline-run-get';
import { connectedPipelineRunGetRoute } from '../remote/remote-pipeline-run-get';

const metadata = {
  name: 'pipeline_run_get',
  title: 'Read a pipeline run',
  description:
    "Shows status and recent output for one pipeline run. Output contains each step's ending and can start mid-line even when outputTruncated is false. On linux-managed, a run's output stays in its step logs, and outputTail holds only its error.",
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading pipeline runs',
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
  shippingSlice: 'S7',
  input: hostPipelineRunGetInputSchema,
  output: hostPipelineRunGetResultSchema,
} satisfies HostToolSpec<HostPipelineRunGetInput, HostPipelineRunGetResult>;

const pipelineRunGetSpec: HostToolSpec<
  HostPipelineRunGetInput,
  HostPipelineRunGetResult
> = {
  ...metadata,
  ...managedPipelineRunGetRoute,
  ...connectedPipelineRunGetRoute,
};

export const pipelineRunGet = defineHostTool(pipelineRunGetSpec);
