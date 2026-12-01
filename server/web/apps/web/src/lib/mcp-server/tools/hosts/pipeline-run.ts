import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostPipelineRunInputSchema,
  hostPipelineRunResultSchema,
  type HostPipelineRunInput,
  type HostPipelineRunResult,
} from '../../host-wire/task-chat';
import { managedPipelineRunRoute } from '../cloud/cloud-pipeline-run';

const metadata = {
  name: 'pipeline_run',
  title: 'Run a pipeline',
  description:
    "Starts a run of one pipeline for an owner: Personal, or the organization organizationId names. pipelineId is a pipeline's ID, such as one pipeline_list returns. inputs are the pipeline's declared inputs. A run may wait in a queue before it starts; read it with pipeline_run_get. Reuse the same idempotency key for retries.",
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Running pipelines',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: [],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'pipeline',
    action: 'Run a pipeline',
    effects: ['Starts a run of this pipeline, which uses AI credits.'],
    targetResolvers: [
      {
        argument: 'pipelineId',
        resourceKind: 'pipeline',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: true,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'starts, reads and stops a pipeline run on linux-managed',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: hostPipelineRunInputSchema,
  output: hostPipelineRunResultSchema,
} satisfies HostToolSpec<HostPipelineRunInput, HostPipelineRunResult>;

const pipelineRunSpec: HostToolSpec<
  HostPipelineRunInput,
  HostPipelineRunResult
> = {
  ...metadata,
  ...managedPipelineRunRoute,
};

export const pipelineRun = defineHostTool(pipelineRunSpec);
