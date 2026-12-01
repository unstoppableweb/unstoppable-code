import { listOrganizationsForUserIncludingPersonal } from '@/lib/teams/team-service';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError } from '../../tool-errors';
import {
  organizationListInputSchema,
  organizationListOutputSchema,
  type OrganizationListOutput,
} from './organization-schemas';
import { organizationRoleWire, resolveOrgRead } from './common';

const DEFAULT_LIMIT = 50;

/** Lists the caller's current connection-visible organizations, including Personal. */
export const orgList = defineTool({
  name: 'org_list',
  server: 'account',
  title: 'List your organizations',
  description:
    'Lists your current visible organizations, including Personal. Lapsed organizations remain listed with their current Teams state. Use the last organization ID as the cursor for the next page.',
  group: 'org',
  access: 'read',
  requiredScope: 'org:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: DEFAULT_LIMIT,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/organizations.test.ts',
    testCase:
      'projects the actual browser organization list and adds connection-visible Personal state',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationListInputSchema,
  output: organizationListOutputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<OrganizationListOutput>> => {
    try {
      const summaries = await listOrganizationsForUserIncludingPersonal({
        id: context.user.id,
      });
      const candidates = summaries.filter(
        (organization) =>
          context.policy.organizations.mode === 'all' ||
          context.policy.organizations.organizationIds.includes(
            organization.id,
          ),
      );
      const items: OrganizationListOutput['items'] = [];

      for (const summary of candidates) {
        const resolved = await resolveOrgRead(context, summary.id, {
          minRole: null,
          allowPersonal: true,
        });
        // A membership, selection, owner exclusion, or owner policy can change
        // between discovery and resolution. Hide that row rather than making
        // one denied organization fail the whole discovery page.
        if (!resolved.ok) continue;

        items.push({
          organizationId: resolved.organization.externalId,
          name: resolved.organization.name,
          role: organizationRoleWire(resolved.organization.role),
          personal: resolved.organization.personal,
          // compat: the published output schema requires `lapsed`.
          lapsed: false,
        });
      }

      items.sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          left.organizationId.localeCompare(right.organizationId),
      );

      let start = 0;
      if (input.cursor !== undefined && input.cursor !== null) {
        const cursorIndex = items.findIndex(
          (item) => item.organizationId === input.cursor,
        );
        if (cursorIndex < 0) {
          return {
            ok: false,
            error: toolError(
              'invalid_argument',
              'The organization cursor must identify a currently visible organization.',
            ),
          };
        }
        start = cursorIndex + 1;
      }

      const limit = input.limit ?? DEFAULT_LIMIT;
      const page = items.slice(start, start + limit);
      const hasMore = start + page.length < items.length;
      const lastItem = page[page.length - 1];
      return {
        ok: true,
        output: {
          items: page,
          nextCursor: hasMore ? (lastItem?.organizationId ?? null) : null,
        },
        text: `Returned ${page.length} visible organizations.`,
      };
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'Organizations could not be listed.',
        ),
      };
    }
  },
});
