import {
  getOrgCreditsSummary,
  getUserCreditsSummary,
  type CreditsSummary,
} from '@/lib/billing/credits-summary-service';
import { BillingServiceError } from '@/lib/billing/billing-errors';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import {
  creditsSummaryOutputSchema,
  usageCreditsInputSchema,
  type CreditsSummaryOutput,
} from './credits-schemas';

function failureFor(error: unknown): ToolError {
  if (error instanceof BillingServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The credits request is invalid.');
    }
    if (error.status === 404) {
      return toolError(
        'not_found',
        'The requested credits wallet was not found.',
      );
    }
  }
  if (error instanceof TeamServiceError) {
    if (error.status === 400) {
      return toolError('invalid_argument', 'The credits request is invalid.');
    }
    if (error.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (error.status === 404) {
      return toolError(
        'not_found',
        'The requested credits wallet was not found.',
      );
    }
  }
  return toolError('internal_error', 'The credits summary could not be read.');
}

function projectCreditsSummary(summary: CreditsSummary): CreditsSummaryOutput {
  return {
    balanceCredits: summary.balanceCredits,
    balanceUsd: summary.balanceUsd,
    creditPriceUsd: summary.creditPriceUsd,
    split: {
      dripCredits: summary.split.dripCredits,
      allotmentCredits: summary.split.allotmentCredits,
      purchasedCredits: summary.split.purchasedCredits,
    },
    allotmentTotalCredits: summary.allotmentTotalCredits,
    dailyDripCapCredits: 0,
    dailyDrip: { enabled: false, capCredits: 0 },
    nextRefillAt: null,
    nextAllotmentAt: summary.nextAllotmentAt,
    autoTopUp: {
      enabled: summary.autoTopUp.enabled,
      amountUsd: summary.autoTopUp.amountUsd,
      thresholdCredits: summary.autoTopUp.thresholdCredits,
      maxMonthlyUsd: summary.autoTopUp.maxMonthlyUsd,
      disabledReason: summary.autoTopUp.disabledReason,
    },
    monthlySpentUsd: summary.monthlySpentUsd,
    usedThisCycleCredits: summary.usedThisCycleCredits,
    usagePeriodStart: summary.usagePeriodStart,
    usagePeriodEnd: summary.usagePeriodEnd,
    usagePeriodKind: summary.usagePeriodKind,
    monthlyResetAt: summary.monthlyResetAt,
    activeSource: summary.activeSource,
    udLinked: summary.udLinked,
    ...(summary.orgPool === undefined ? {} : { orgPool: summary.orgPool }),
    ...(summary.seatCount === undefined
      ? {}
      : { seatCount: summary.seatCount }),
    ...(summary.perSeatAllotmentCredits === undefined
      ? {}
      : { perSeatAllotmentCredits: summary.perSeatAllotmentCredits }),
  };
}

/** Reads the caller's personal wallet or one explicitly selected org pool. */
export const usageCreditsGet = defineTool({
  name: 'usage_credits_get',
  server: 'account',
  title: 'See your AI credit balance',
  description:
    'Returns your personal AI credit balance, or the balance for an explicitly selected organization wallet where you are an Owner or Admin.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/credits.test.ts',
    testCase: 'matches the personal credits browser route response',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: usageCreditsInputSchema,
  output: creditsSummaryOutputSchema,
  run: async (
    input,
    context,
  ): Promise<ToolServiceOutcome<CreditsSummaryOutput>> => {
    if (input.organizationId === undefined) {
      try {
        const summary = await getUserCreditsSummary({
          id: context.user.id,
          externalId: context.user.externalId,
        });
        return {
          ok: true,
          output: projectCreditsSummary(summary),
          text: `Your personal wallet has ${summary.balanceCredits} credits.`,
        };
      } catch (error) {
        return { ok: false, error: failureFor(error) };
      }
    }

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
          'Omit organizationId to read your personal credits wallet.',
        ),
      };
    }

    try {
      const summary = await getOrgCreditsSummary(
        { id: context.user.id },
        resolved.organization.externalId,
      );
      return {
        ok: true,
        output: projectCreditsSummary(summary),
        text: `${resolved.organization.name} has ${summary.balanceCredits} credits.`,
      };
    } catch (error) {
      return { ok: false, error: failureFor(error) };
    }
  },
});
