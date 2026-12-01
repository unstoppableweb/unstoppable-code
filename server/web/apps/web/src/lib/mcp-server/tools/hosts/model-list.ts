import { z } from 'zod';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import {
  runCloudModelList,
  type CloudModelListOutput,
} from '../cloud/cloud-model-list';
import { connectedModelListRoute } from '../remote/remote-model-list';
import {
  connectedHostModelListInputSchema,
  connectedHostModelListOutputSchema,
  hostModelListInputSchema,
  hostModelListOutputSchema,
  projectHostModelList,
  type ConnectedHostModelListOutput,
} from '../../host-wire/discovery-catalogs';
import { hostIdSchema } from '../../host-wire';
import { toolError } from '../../tool-errors';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ToolDefinition } from '../../types';

const modelListInputSchema = z
  .strictObject({
    host: hostIdSchema,
    organizationId: z.uuid().optional(),
    projectId: z.uuid().optional(),
  })
  .superRefine((input, context) => {
    if (input.host === 'linux-managed' && input.organizationId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['organizationId'],
        message: 'organizationId is required for this host.',
      });
    } else if (
      input.host !== 'linux-managed' &&
      input.organizationId !== undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['organizationId'],
        message: 'organizationId is not supported for this host.',
      });
    }
  });

const connectedModelItemSchema =
  connectedHostModelListOutputSchema.shape.items.element.safeExtend({
    host: hostModelListOutputSchema.shape.host,
  });

const modelListOutputSchema = z.strictObject({
  host: hostModelListOutputSchema.shape.host,
  items: z
    .array(
      z.union([
        hostModelListOutputSchema.shape.items.element,
        connectedModelItemSchema,
      ]),
    )
    .max(200),
  source: z.union([
    hostModelListOutputSchema.shape.source,
    connectedHostModelListOutputSchema.shape.source,
  ]),
  modelLibrary: hostModelListOutputSchema.shape.modelLibrary.optional(),
  defaultModelId: hostModelListOutputSchema.shape.defaultModelId.optional(),
  defaultModelBlocked:
    hostModelListOutputSchema.shape.defaultModelBlocked.optional(),
  defaultModelUnavailable:
    hostModelListOutputSchema.shape.defaultModelUnavailable.optional(),
  defaultModelFallbackId:
    hostModelListOutputSchema.shape.defaultModelFallbackId.optional(),
  observationKind: hostModelListOutputSchema.shape.observationKind.optional(),
  observedAt: hostModelListOutputSchema.shape.observedAt.optional(),
  repliedAt: hostModelListOutputSchema.shape.repliedAt.optional(),
});

type ModelListInput = z.infer<typeof modelListInputSchema>;
type ModelListOutput = z.infer<typeof modelListOutputSchema>;

function invalidArgument(message: string): ToolServiceOutcome<ModelListOutput> {
  return {
    ok: false,
    error: toolError('invalid_argument', message),
  };
}

function invalidResult(): ToolServiceOutcome<ModelListOutput> {
  return {
    ok: false,
    error: toolError('internal_error', 'The tool could not complete the call.'),
  };
}

function managedOutput(
  outcome: ToolServiceOutcome<CloudModelListOutput>,
  host: string,
): ToolServiceOutcome<ModelListOutput> {
  if (!outcome.ok) return outcome;
  try {
    const output = projectHostModelList(outcome.output, host);
    const checked = hostModelListOutputSchema.safeParse(output);
    return checked.success
      ? { ok: true, output: checked.data, text: outcome.text }
      : invalidResult();
  } catch {
    return invalidResult();
  }
}

function connectedOutput(
  outcome: ToolServiceOutcome<ConnectedHostModelListOutput>,
): ToolServiceOutcome<ModelListOutput> {
  if (!outcome.ok) return outcome;
  const checked = connectedHostModelListOutputSchema.safeParse(outcome.output);
  return checked.success
    ? { ok: true, output: checked.data, text: outcome.text }
    : invalidResult();
}

const modelListSpec: HostToolSpec<ModelListInput, ModelListOutput> = {
  name: 'model_list',
  title: 'List available models',
  description:
    'Lists model availability for the requested scope. Connected hosts use cached catalogs; projectId is optional when their public catalogs agree. If the tool returns project_scope_required, call it with projectId. No provider refresh is performed.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing models',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/model-list.test.ts',
    testCase:
      'dispatches to the shared managed service and repeats host on each result item',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: modelListInputSchema,
  output: modelListOutputSchema,
  managed: async (input, context) => {
    if (input.host !== 'linux-managed') {
      return invalidArgument('The host value does not match this route.');
    }
    const parsed = hostModelListInputSchema.safeParse(input);
    if (!parsed.success) {
      return invalidArgument('The arguments are not valid for this host.');
    }
    const { organizationId, projectId } = parsed.data;
    const cloudInput = {
      organizationId,
      ...(projectId === undefined ? {} : { projectId }),
    };
    return managedOutput(
      await runCloudModelList(cloudInput, context),
      input.host,
    );
  },
  connected: async (input, context, remote) => {
    if (input.host === 'linux-managed') {
      return invalidArgument('The host value does not match this route.');
    }
    const parsed = connectedHostModelListInputSchema.safeParse(input);
    if (!parsed.success) {
      return invalidArgument('The arguments are not valid for this host.');
    }
    const outcome = await connectedModelListRoute.connected(
      parsed.data,
      context,
      remote,
    );
    return connectedOutput(outcome);
  },
};

export const modelList: ToolDefinition = defineHostTool(modelListSpec);
