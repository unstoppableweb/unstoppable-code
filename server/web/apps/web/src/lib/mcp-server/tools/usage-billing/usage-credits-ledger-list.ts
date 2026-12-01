import {
  getOrgLedgerPage,
  getUserLedgerPage,
} from '@/lib/billing/ledger-history-service';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import { isCanonicalUuid } from '@/lib/uuid';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import {
  usageCreditsLedgerInputSchema,
  usageCreditsLedgerOutputSchema,
  type UsageCreditsLedgerOutput,
} from './credits-schemas';

function failureFor(error: unknown): ToolError {
  if (error instanceof BillingServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The ledger request is invalid.');
    }
    if (error.status === 404) {
      return toolError('not_found', 'The requested ledger page was not found.');
    }
  }
  if (error instanceof TeamServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The ledger request is invalid.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'An organization ADMIN role is required.',
      );
    }
    if (error.status === 404) {
      return toolError('not_found', 'The requested ledger page was not found.');
    }
  }
  return toolError('internal_error', 'The credits ledger could not be read.');
}

/** Lists safe credit activity for the caller or one explicit org. */
export const usageCreditsLedgerList = defineTool({
  name: 'usage_credits_ledger_list',
  server: 'account',
  title: 'List AI credit activity',
  description:
    'Lists customer-safe AI credit activity from your personal wallet or an explicitly selected organization wallet.',
  group: 'usage',
  access: 'read',
  requiredScope: 'usage:read',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: ['billing'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 20,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/credits.test.ts',
    testCase: 'matches the personal ledger browser route projection',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: usageCreditsLedgerInputSchema,
  output: usageCreditsLedgerOutputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<UsageCreditsLedgerOutput>> => {
    let organizationId: string | undefined;
    if (input.organizationId !== undefined) {
      const resolved = await resolveOrganizationTarget(
        context,
        input.organizationId,
        { access: 'read', minRole: 'ADMIN' },
      );
      if (!resolved.ok) return resolved;
      if (resolved.organization.personal) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'Personal credit history uses the personal lane; omit organizationId.',
          ),
        };
      }
      organizationId = resolved.organization.externalId;
    }

    if (input.cursor !== undefined && !isCanonicalUuid(input.cursor)) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The ledger cursor must be a canonical lowercase UUID.',
        ),
      };
    }

    const options = {
      limit: input.limit,
      cursor: input.cursor,
      strictCursor: true,
    };
    try {
      const page =
        organizationId === undefined
          ? await getUserLedgerPage({ userId: context.user.id }, '', options)
          : await getOrgLedgerPage(
              { id: context.user.id },
              organizationId,
              '',
              options,
            );
      return {
        ok: true,
        output: {
          items: page.entries.map((entry) => ({
            id: entry.id,
            createdAt: entry.createdAt,
            credits: entry.credits,
            source: 'canopy',
            description: entry.description ?? 'AI credit activity',
          })),
          nextCursor: page.nextCursor ?? null,
        },
        text: `Returned ${page.entries.length} AI credit ledger entries.`,
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
