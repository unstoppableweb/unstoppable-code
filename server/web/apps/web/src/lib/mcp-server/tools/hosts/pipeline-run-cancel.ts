import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostPipelineRunCancelInputSchema,
  hostPipelineRunCancelResultSchema,
  type HostPipelineRunCancelInput,
  type HostPipelineRunCancelResult,
} from '../../host-wire/task-chat';
import { managedPipelineRunCancelRoute } from '../cloud/cloud-pipeline-run-cancel';

const metadata = {
  name: 'pipeline_run_cancel',
  title: 'Stop a pipeline run',
  description:
    'Requests a stop for one pipeline run. The run may keep going until its current step stops; read it with pipeline_run_get. Reuse the same idempotency key for retries.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Stopping pipeline runs',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: [],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'pipeline',
    action: 'Stop a pipeline run',
    effects: [
      'Requests a stop for this run. Finished steps keep their results.',
    ],
    targetResolvers: [
      {
        argument: 'runId',
        resourceKind: 'pipeline_run',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: false,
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
  input: hostPipelineRunCancelInputSchema,
  output: hostPipelineRunCancelResultSchema,
} satisfies HostToolSpec<
  HostPipelineRunCancelInput,
  HostPipelineRunCancelResult
>;

const pipelineRunCancelSpec: HostToolSpec<
  HostPipelineRunCancelInput,
  HostPipelineRunCancelResult
> = {
  ...metadata,
  ...managedPipelineRunCancelRoute,
};

export const pipelineRunCancel = defineHostTool(pipelineRunCancelSpec);
