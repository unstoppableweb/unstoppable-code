import {
  getOrgBillingSummary,
  getUserBillingSummary,
} from '@/lib/billing/billing-summary-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import {
  billingGetInputSchema,
  billingGetOutputSchema,
} from './billing-schemas';

function billingServiceError(error: unknown): ToolError | null {
  if (!(error instanceof TeamServiceError)) return null;
  if (error.status === 400) {
    return toolError(
      'invalid_argument',
      'The billing organization is invalid.',
    );
  }
  if (error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (error.status === 404) {
    return toolError('not_found', 'This organization was not found.');
  }
  return null;
}

/** Read the caller's billing summary or an explicitly selected org summary. */
export const billingGet = defineTool({
  name: 'billing_get',
  server: 'account',
  title: 'Billing summary',
  description:
    'Returns your personal billing summary or the summary for an explicitly selected organization, including plan, renewal, payment method, credits, and lapse state.',
  group: 'billing',
  access: 'read',
  requiredScope: 'billing:read',
  minOrganizationRole: 'MEMBER',
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: ['billing'],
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/billing.test.ts',
    testCase:
      'matches the personal and organization browser billing routes for allowed and denied targets',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: billingGetInputSchema,
  output: billingGetOutputSchema,
  run: async (input, context) => {
    if (input.organizationId === undefined) {
      try {
        const summary = await getUserBillingSummary({
          id: context.user.id,
          externalId: context.user.externalId,
        });
        return {
          ok: true,
          output: { ...summary },
          text: 'Your personal billing summary is ready.',
        };
      } catch {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The billing summary could not be loaded.',
          ),
        };
      }
    }

    const resolved = await resolveOrganizationTarget(
      context,
      input.organizationId,
      { access: 'read', minRole: 'MEMBER' },
    );
    if (!resolved.ok) return resolved;
    if (resolved.organization.personal) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'Personal billing is the default summary; omit organizationId to read it.',
        ),
      };
    }

    try {
      const summary = await getOrgBillingSummary(
        { id: context.user.id },
        resolved.organization.externalId,
      );
      return {
        ok: true,
        output: { ...summary },
        text: `Billing summary for ${resolved.organization.name} is ready.`,
      };
    } catch (error) {
      const mapped = billingServiceError(error);
      return {
        ok: false,
        error:
          mapped ??
          toolError(
            'internal_error',
            'The billing summary could not be loaded.',
          ),
      };
    }
  },
});
