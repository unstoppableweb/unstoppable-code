import {
  projectUpdateInputSchema as portableProjectUpdateInputSchema,
  projectUpdateResultSchema as portableProjectUpdateResultSchema,
  type ProjectUpdateInput as PortableProjectUpdateInput,
} from '@canopy/protocol/portable-tasks';
import { z } from 'zod';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import type { ToolServiceOutcome } from '../../define-tool';
import {
  projectUpdateForHost,
  projectUpdateInputSchema,
  projectUpdateResultSchema,
  type HostProjectUpdateResult,
} from '../../host-wire/projects';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
} from '../../tool-errors';
import { managedProjectOrganization } from './managed-organization';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  prepareCloudProjectUpdate,
  reconcileCloudProjectUpdate,
  runCloudProjectUpdate,
} from '../cloud/cloud-project-update';

type ProjectUpdateInput = z.infer<typeof projectUpdateInputSchema>;
type PortableProjectUpdateResult = Parameters<typeof projectUpdateForHost>[0];

const projectUpdateHostSupport: NonNullable<
  HostToolSpec<ProjectUpdateInput, HostProjectUpdateResult>['hostSupport']
> = {
  managed: true,
  connected: false,
  action: 'Updating projects',
};

const projectUpdateHostFeatureGates: NonNullable<
  HostToolSpec<ProjectUpdateInput, HostProjectUpdateResult>['hostFeatureGates']
> = {
  managed: ['cloud:agents'],
  connected: [],
};

function legacyProjectUpdateInput(
  input: ProjectUpdateInput,
  organizationId: string,
): PortableProjectUpdateInput {
  return portableProjectUpdateInputSchema.parse({
    organizationId,
    projectId: input.projectId,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.description === undefined
      ? {}
      : { description: input.description }),
  });
}

function projectUpdateOutcome(
  outcome: ToolServiceOutcome<PortableProjectUpdateResult>,
  host: string,
): ToolServiceOutcome<HostProjectUpdateResult> {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    output: projectUpdateForHost(outcome.output, host),
    text: 'Project updated.',
  };
}

export async function prepareProjectUpdate(
  input: ProjectUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const organization = await managedProjectOrganization(context, input);
  if (!organization.ok) return organization;
  const legacyInput = legacyProjectUpdateInput(
    input,
    organization.organizationId,
  );
  return prepareCloudProjectUpdate(legacyInput, context);
}

export async function reconcileProjectUpdate(
  input: ProjectUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const organization = await managedProjectOrganization(context, input);
  if (!organization.ok) return toolErrorResult(organization.error);
  const legacyInput = legacyProjectUpdateInput(
    input,
    organization.organizationId,
  );
  const result = await reconcileCloudProjectUpdate(legacyInput, context);
  if (result === null || result.isError) return result;

  const parsed = portableProjectUpdateResultSchema.safeParse(
    result.structuredContent,
  );
  if (!parsed.success) {
    return toolErrorResult(
      toolError('internal_error', 'The tool could not complete the call.'),
    );
  }
  return toolSuccessResult(
    projectUpdateForHost(parsed.data, input.host),
    'Project updated.',
  );
}

const projectUpdateSpec: HostToolSpec<
  ProjectUpdateInput,
  HostProjectUpdateResult
> = {
  name: 'project_update',
  title: 'Update a project',
  description:
    'Updates the name or description of a project in the explicitly selected organization.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    ...projectUpdateHostSupport,
  },
  hostFeatureGates: projectUpdateHostFeatureGates,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Update a project',
    effects: ['Updates the selected project name or description.'],
    targetResolvers: [
      {
        argument: 'projectId',
        resourceKind: 'cloud_project',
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
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/project-update.test.ts',
    testCase:
      'dispatches managed updates through the shared host service and projects the result',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: projectUpdateInputSchema,
  output: projectUpdateResultSchema,
  managedPrepare: prepareProjectUpdate,
  managedReconcile: reconcileProjectUpdate,
  managed: async (input, context) => {
    const organization = await managedProjectOrganization(context, input);
    if (!organization.ok) return organization;
    const legacyInput = legacyProjectUpdateInput(
      input,
      organization.organizationId,
    );
    return projectUpdateOutcome(
      await runCloudProjectUpdate(legacyInput, context),
      input.host,
    );
  },
};

export const projectUpdate = defineHostTool(projectUpdateSpec);
