import { requireConnectionMemoryExplorerAccess } from '@/lib/memory-explorer/connection-facts';
import { getFactDetail } from '@/lib/memory-explorer/facts-service';
import { TeamServiceError } from '@/lib/teams/team-service';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { resolveMemoryTarget } from './common';
import {
  memoryFactGetInputSchema,
  memoryFactGetOutputSchema,
  projectExplorerFactDetail,
  type MemoryFactGetInput,
  type MemoryFactGetOutput,
} from './explorer-schemas';

function opaqueNotFound(): ToolError {
  return toolError('not_found', 'Memory facts were not found.');
}

function internalError(): ToolError {
  return toolError('internal_error', 'The memory fact could not be loaded.');
}

export const memoryFactGet = defineTool({
  name: 'memory_fact_get',
  server: 'account',
  title: 'Get organization memory fact',
  description:
    'Returns one fact and its bounded source and supersession details from an explicitly selected organization’s Memory Explorer. Requires an organization owner or admin and an enabled organization-memory feature on a Teams organization. Unknown and foreign fact IDs are indistinguishable from ineligible access; truncation flags identify shortened or omitted fields.',
  group: 'memory',
  access: 'read',
  requiredScope: 'memory:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/memory/memory-explorer.test.ts',
    testCase:
      'matches Memory Explorer fact detail with opaque foreign and ineligible not-found behavior',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: memoryFactGetInputSchema,
  output: memoryFactGetOutputSchema,
  run: async (
    input: MemoryFactGetInput,
    context: ServerAuthorizedToolContext,
  ): Promise<
    | { ok: true; output: MemoryFactGetOutput; text: string }
    | { ok: false; error: ToolError }
  > => {
    try {
      const resolved = await resolveMemoryTarget(
        context,
        input.organizationId,
        'read',
      );
      if (!resolved.ok) return resolved;
      if (resolved.organization === null) {
        return { ok: false, error: opaqueNotFound() };
      }

      const access = await requireConnectionMemoryExplorerAccess(
        context,
        resolved.organization.externalId,
      );
      if (!access.ok) return access;

      const detail = await getFactDetail(
        access.access.organizationId,
        input.factId,
      );
      const output = projectExplorerFactDetail(detail);
      return {
        ok: true,
        output,
        text: `Loaded memory fact ${output.fact.id}.`,
      };
    } catch (error) {
      if (error instanceof TeamServiceError && error.status === 404) {
        return { ok: false, error: opaqueNotFound() };
      }
      return { ok: false, error: internalError() };
    }
  },
});
