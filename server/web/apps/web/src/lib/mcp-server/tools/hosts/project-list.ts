import { z } from 'zod';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { hostSupportError } from '../../hosts';
import {
  projectListForHost,
  projectListInputSchema,
  projectListResultSchema,
  type HostProjectListResult,
} from '../../host-wire/projects';
import { toolError, type ToolError } from '../../tool-errors';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ToolDefinition } from '../../types';
import { runCloudProjectList } from '../cloud/cloud-project-list';
import { runConnectedProjectList } from '../remote/remote-project-list';

type ProjectListInput = z.infer<typeof projectListInputSchema>;
type PortableProjectListResult = Parameters<typeof projectListForHost>[0];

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

function projectListOutcome(
  outcome: ToolServiceOutcome<PortableProjectListResult>,
  host: string,
): ToolServiceOutcome<HostProjectListResult> {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    output: projectListForHost(outcome.output, host),
    text: 'Projects loaded.',
  };
}

const projectListSpec: HostToolSpec<ProjectListInput, HostProjectListResult> = {
  name: 'project_list',
  title: 'List projects',
  description:
    'Lists projects visible on one host. Connected hosts can use cached results or request a live read.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing projects',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 50,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/project-list.test.ts',
    testCase:
      'dispatches connected lists through the pre-resolved connected service and projects neutral results',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: projectListInputSchema,
  output: projectListResultSchema,
  managed: async (input, context) => {
    if (input.noCache !== undefined) {
      return { ok: false, error: liveReadError() };
    }
    const outcome = await runCloudProjectList(
      {
        limit: input.limit,
        ...(input.organizationId === undefined
          ? {}
          : { organizationId: input.organizationId }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      context,
    );
    return projectListOutcome(outcome, input.host);
  },
  connected: async (input, context, remote) => {
    if (input.organizationId !== undefined) {
      return { ok: false, error: organizationFilterError() };
    }
    const outcome = await runConnectedProjectList(
      {
        noCache: input.noCache === true,
        limit: input.limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      },
      context,
      remote,
    );
    return projectListOutcome(outcome, remote.hostCode);
  },
};

export const projectList = defineHostTool(projectListSpec);
