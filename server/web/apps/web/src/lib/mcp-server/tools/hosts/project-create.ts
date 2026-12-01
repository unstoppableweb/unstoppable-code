import {
  projectCreateResultSchema as portableProjectCreateResultSchema,
  type ProjectCreateInput as PortableProjectCreateInput,
} from '@canopy/protocol/portable-tasks';
import { z } from 'zod';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import type { ToolServiceOutcome } from '../../define-tool';
import {
  projectCreateForHost,
  projectCreateInputSchema,
  projectCreateResultSchema,
  type HostProjectCreateResult,
} from '../../host-wire/projects';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  prepareCloudProjectCreate,
  reconcileCloudProjectCreate,
  runCloudProjectCreate,
} from '../cloud/cloud-project-create';

type ProjectCreateInput = z.infer<typeof projectCreateInputSchema>;
type PortableProjectCreateResult = Parameters<typeof projectCreateForHost>[0];

const projectCreateHostSupport: NonNullable<
  HostToolSpec<ProjectCreateInput, HostProjectCreateResult>['hostSupport']
> = {
  managed: true,
  connected: false,
  action: 'Creating projects',
};

const projectCreateHostFeatureGates: NonNullable<
  HostToolSpec<ProjectCreateInput, HostProjectCreateResult>['hostFeatureGates']
> = {
  managed: ['cloud:agents'],
  connected: [],
};

function legacyProjectCreateInput(
  input: ProjectCreateInput,
): PortableProjectCreateInput {
  return {
    organizationId: input.organizationId,
    name: input.name,
    idempotencyKey: input.idempotencyKey,
    ...(input.repositoryId === undefined
      ? {}
      : { repositoryId: input.repositoryId }),
    ...(input.baseBranch === undefined ? {} : { baseBranch: input.baseBranch }),
  };
}

function projectCreateOutcome(
  outcome: ToolServiceOutcome<PortableProjectCreateResult>,
  host: string,
): ToolServiceOutcome<HostProjectCreateResult> {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    output: projectCreateForHost(outcome.output, host),
    text: 'Project created.',
  };
}

export async function prepareProjectCreate(
  input: ProjectCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const legacyInput = legacyProjectCreateInput(input);
  return prepareCloudProjectCreate(legacyInput, context);
}

export async function reconcileProjectCreate(
  input: ProjectCreateInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const legacyInput = legacyProjectCreateInput(input);
  const result = await reconcileCloudProjectCreate(legacyInput, context);
  if (result === null || result.isError) return result;

  const parsed = portableProjectCreateResultSchema.safeParse(
    result.structuredContent,
  );
  if (!parsed.success) {
    return toolErrorResult(
      toolError('internal_error', 'The tool could not complete the call.'),
    );
  }
  return toolSuccessResult(
    projectCreateForHost(parsed.data, input.host),
    'Project created.',
  );
}

const projectCreateSpec: HostToolSpec<
  ProjectCreateInput,
  HostProjectCreateResult
> = {
  name: 'project_create',
  title: 'Create a project',
  description:
    'Creates a project in the explicitly selected organization. Repository-backed projects are available only in Personal when repository access is enabled.',
  access: 'write',
  requiredScope: 'tasks:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    ...projectCreateHostSupport,
  },
  hostFeatureGates: projectCreateHostFeatureGates,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Create a project in {organization}',
    effects: ['Creates the selected project.'],
    targetResolvers: [
      {
        argument: 'organizationId',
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
    idempotentHint: false,
    openWorldHint: true,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/project-create.test.ts',
    testCase:
      'dispatches managed creation through the shared host service and projects the result',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: projectCreateInputSchema,
  output: projectCreateResultSchema,
  managedPrepare: prepareProjectCreate,
  managedReconcile: reconcileProjectCreate,
  managed: async (input, context) => {
    const legacyInput = legacyProjectCreateInput(input);
    return projectCreateOutcome(
      await runCloudProjectCreate(legacyInput, context),
      input.host,
    );
  },
};

export const projectCreate = defineHostTool(projectCreateSpec);
