import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  hostTaskCreateInputSchema,
  hostTaskCreateResultSchema,
  hostTaskCreateResultSchemaForInput,
  type HostTaskCreateInput,
  type HostTaskCreateResult,
} from '../../host-wire/task-chat';
import { managedTaskCreateRoute } from '../cloud/cloud-task-create';
import { connectedTaskCreateRoute } from '../remote/remote-task-create';
import { withInputBoundHostOutput } from './input-bound-route';

const metadata = {
  name: 'task_create',
  title: 'Create a task',
  description:
    'Creates a task in a project and can submit its first instruction. Direct connected hosts support the default source or a base branch and model/planMode settings; other creation options require capabilities unavailable on that route. While a direct task checkout sets up, the call returns host_in_progress, and calling again with the same idempotency key creates the chat and sends the first instruction. Reuse the same idempotency key to resume or retrieve the result.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Creating tasks',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Create a task',
    effects: [
      'Creates a task and submits its first instruction when provided.',
    ],
    targetResolvers: [
      {
        argument: 'projectId',
        resourceKind: 'project',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: true,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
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
    testCase: 'creates, sends and reads tasks on connected hosts',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostTaskCreateInputSchema,
  output: hostTaskCreateResultSchema,
} satisfies HostToolSpec<HostTaskCreateInput, HostTaskCreateResult>;

const taskCreateRoutes = withInputBoundHostOutput(
  { ...managedTaskCreateRoute, ...connectedTaskCreateRoute },
  hostTaskCreateResultSchemaForInput,
);

const taskCreateSpec = {
  ...metadata,
  ...taskCreateRoutes,
} satisfies HostToolSpec<HostTaskCreateInput, HostTaskCreateResult>;

export const taskCreate = defineHostTool(taskCreateSpec);
