import { z } from 'zod';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { hostSupportError } from '../../hosts';
import {
  projectGetForHost,
  projectGetInputSchema,
  projectGetResultSchema,
  type HostProjectGetResult,
} from '../../host-wire/projects';
import { toolError, type ToolError } from '../../tool-errors';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ToolDefinition } from '../../types';
import { runCloudProjectGet } from '../cloud/cloud-project-get';
import { runConnectedProjectGet } from '../remote/remote-project-get';
import { managedProjectOrganization } from './managed-organization';

type ProjectGetInput = z.infer<typeof projectGetInputSchema>;
type PortableProjectGetResult = Parameters<typeof projectGetForHost>[0];

const ORGANIZATION_FILTER_SUPPORT: Pick<ToolDefinition, 'hostSupport'> = {
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Choosing an organization',
  },
};

const LIVE_READ_SUPPORT: Pick<ToolDefinition, 'hostSupport'> = {
  hostSupport: {
    managed: false,
    connected: true,
    action: 'Requesting a live project read',
  },
};

function organizationFilterError(): ToolError {
  return (
    hostSupportError(ORGANIZATION_FILTER_SUPPORT, 'connected') ??
    toolError('internal_error', 'The tool could not complete the call.')
  );
}

function liveReadError(): ToolError {
  return (
    hostSupportError(LIVE_READ_SUPPORT, 'managed') ??
    toolError('internal_error', 'The tool could not complete the call.')
  );
}

function projectGetOutcome(
  outcome: ToolServiceOutcome<PortableProjectGetResult>,
  host: string,
): ToolServiceOutcome<HostProjectGetResult> {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    output: projectGetForHost(outcome.output, host),
    text: 'Project details loaded.',
  };
}

const projectGetSpec: HostToolSpec<ProjectGetInput, HostProjectGetResult> = {
  name: 'project_get',
  title: 'Read a project',
  description:
    'Shows the name, kind and status of a project on one host. Connected hosts can use cached results or request a live read.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading projects',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/project-get.test.ts',
    testCase:
      'dispatches connected reads through the pre-resolved service and projects neutral results',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: projectGetInputSchema,
  output: projectGetResultSchema,
  managed: async (input, context) => {
    if (input.noCache !== undefined) {
      return { ok: false, error: liveReadError() };
    }
    const organization = await managedProjectOrganization(context, input);
    if (!organization.ok) return organization;
    const outcome = await runCloudProjectGet(
      {
        organizationId: organization.organizationId,
        projectId: input.projectId,
      },
      context,
    );
    return projectGetOutcome(outcome, input.host);
  },
  connected: async (input, context, remote) => {
    if (input.organizationId !== undefined) {
      return { ok: false, error: organizationFilterError() };
    }
    const outcome = await runConnectedProjectGet(
      { projectId: input.projectId, noCache: input.noCache === true },
      context,
      remote,
    );
    return projectGetOutcome(outcome, remote.hostCode);
  },
};

export const projectGet = defineHostTool(projectGetSpec);
