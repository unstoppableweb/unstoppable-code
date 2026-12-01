import { Buffer } from 'node:buffer';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import type { ToolServiceOutcome } from '../../define-tool';
import {
  hostRepositoryListInputSchema,
  hostRepositoryListOutputSchema,
  projectHostRepositoryList,
  type HostRepositoryListInput,
  type HostRepositoryListOutput,
} from '../../host-wire/discovery-catalogs';
import {
  runCloudRepositoryList,
  type CloudRepositoryListOutput,
  type CloudRepositoryListResultSizer,
} from '../cloud/cloud-repository-list';
import type { ToolDefinition } from '../../types';

function hostResultSize(
  output: CloudRepositoryListOutput,
  text: string,
  host: string,
): number {
  return Buffer.byteLength(
    JSON.stringify({
      content: [{ type: 'text', text: text.slice(0, 8192) }],
      structuredContent: projectHostRepositoryList(output, host),
      isError: false,
    }),
    'utf8',
  );
}

function projectOutcome(
  outcome: ToolServiceOutcome<CloudRepositoryListOutput>,
  host: string,
): ToolServiceOutcome<HostRepositoryListOutput> {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    output: projectHostRepositoryList(outcome.output, host),
    text: outcome.text,
  };
}

const repositoryListSpec: HostToolSpec<
  HostRepositoryListInput,
  HostRepositoryListOutput
> = {
  name: 'repository_list',
  title: 'List available repositories',
  description:
    'Lists repositories from an active GitHub installation available to your account.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: false,
    action: 'Listing repositories',
  },
  hostFeatureGates: {
    managed: ['cloud:agents', 'cloud:git'],
    connected: [],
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
    actsOnRemote: false,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/hosts/repository-list.test.ts',
    testCase:
      'dispatches to the shared managed service and repeats host on all rows',
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
  input: hostRepositoryListInputSchema,
  output: hostRepositoryListOutputSchema,
  managed: async (input, context) => {
    const { host, ...cloudInput } = input;
    const resultSizer: CloudRepositoryListResultSizer = (output, text) =>
      hostResultSize(output, text, host);
    const outcome = await runCloudRepositoryList(
      cloudInput,
      context,
      resultSizer,
    );
    return projectOutcome(outcome, host);
  },
};

export const repositoryList: ToolDefinition =
  defineHostTool(repositoryListSpec);
