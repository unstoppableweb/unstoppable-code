import { z } from 'zod';
import {
  BILLING_CAPABILITIES,
  MODEL_LIBRARY_ACCESS_VALUES,
} from '@canopy/protocol';
import {
  resolveUserEntitlements,
  type UserEntitlements,
} from '@/lib/billing/entitlements';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolError } from '../../tool-errors';

const entitlementSource = z.enum(['trial', 'subscription', 'org_seat', 'none']);
const plan = z.strictObject({ key: z.string(), displayName: z.string() });
const organization = z.strictObject({
  id: z.string().uuid(),
  name: z.string(),
});

const outputSchema = z.strictObject({
  modelLibrary: z.enum(MODEL_LIBRARY_ACCESS_VALUES).optional(),
  freeAccess: z.boolean().optional(),
  plan: plan.nullable(),
  source: entitlementSource,
  trial: z
    .strictObject({ active: z.boolean(), endsAt: z.string().datetime() })
    .nullable(),
  capabilities: z.array(z.enum(BILLING_CAPABILITIES)),
  coveringOrgs: z.array(organization),
  hasPaidOrgSeatCoverage: z.boolean().optional(),
  billingManageableOrg: organization.nullable().optional(),
  displayPlan: plan.extend({ source: entitlementSource }).nullable().optional(),
  aiCreditPriceUsd: z.number().optional(),
  pendingCancellation: z
    .strictObject({
      effectiveAt: z.string().datetime(),
      requestedAt: z.string().datetime().nullable(),
    })
    .nullable(),
});

type UsageEntitlementsOutput = z.infer<typeof outputSchema>;

function projectEntitlements(
  entitlements: UserEntitlements,
): UsageEntitlementsOutput {
  return {
    ...(entitlements.modelLibrary === undefined
      ? {}
      : { modelLibrary: entitlements.modelLibrary }),
    ...(entitlements.freeAccess === undefined
      ? {}
      : { freeAccess: entitlements.freeAccess }),
    plan: entitlements.plan,
    source: entitlements.source,
    trial: entitlements.trial,
    capabilities: entitlements.capabilities,
    coveringOrgs: entitlements.coveringOrgs.map(({ id, name }) => ({
      id,
      name,
    })),
    ...(entitlements.hasPaidOrgSeatCoverage === undefined
      ? {}
      : { hasPaidOrgSeatCoverage: entitlements.hasPaidOrgSeatCoverage }),
    ...(entitlements.billingManageableOrg === undefined
      ? {}
      : { billingManageableOrg: entitlements.billingManageableOrg }),
    ...(entitlements.displayPlan === undefined
      ? {}
      : { displayPlan: entitlements.displayPlan }),
    ...(entitlements.aiCreditPriceUsd === undefined
      ? {}
      : { aiCreditPriceUsd: entitlements.aiCreditPriceUsd }),
    pendingCancellation: entitlements.pendingCancellation,
  };
}

/** Returns only the connection user's resolved capability and plan state. */
export const usageEntitlementsGet = defineTool({
  name: 'usage_entitlements_get',
  server: 'account',
  title: 'See what your plan includes',
  description:
    'Returns your current plan, capabilities, trial state, and the organizations that grant you personal capabilities without selecting a preferred organization.',
  group: 'usage',
  access: 'read',
  requiredScope: 'usage:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/entitlements.test.ts',
    testCase: 'resolves the connection user without invoking the csk route',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z.strictObject({}),
  output: outputSchema,
  run: async (
    _input,
    context,
  ): Promise<ToolServiceOutcome<UsageEntitlementsOutput>> => {
    try {
      const entitlements = await resolveUserEntitlements(
        context.user.externalId,
      );
      return {
        ok: true,
        output: projectEntitlements(entitlements),
        text: `Your current plan is ${entitlements.plan?.displayName ?? 'Free'} (${entitlements.source}).`,
      };
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'Your current plan and entitlements could not be read.',
        ),
      };
    }
  },
});
