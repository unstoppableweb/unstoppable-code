import { prisma } from '@/lib/prisma';
import {
  getTeamUsage,
  parseTeamUsageParams,
} from '@/lib/teams/team-usage-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { resolveOrganizationTarget } from '../../organization-target';
import { defineTool } from '../../define-tool';
import { toolError, type ToolError } from '../../tool-errors';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import type { ServerAuthorizedToolContext } from '../../types';
import type { TeamUsageResponse } from '@canopy/protocol/telemetry';
import {
  usageGetInputSchema,
  usageGetOutputSchema,
  type UsageGetInput,
  type UsageGetOutput,
} from './usage-schemas';

function mapUsageError(error: unknown): ToolError {
  if (!(error instanceof TeamServiceError)) {
    return toolError('internal_error', 'Usage statistics could not be loaded.');
  }
  if (error.status === 400) {
    return toolError('invalid_argument', 'The usage arguments are invalid.');
  }
  if (error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required to view usage statistics.',
    );
  }
  if (error.status === 404) {
    return toolError(
      'not_found',
      'The organization or usage member was not found.',
    );
  }
  return toolError('internal_error', 'Usage statistics could not be loaded.');
}

async function loadBrowserFeatureIdentity(
  context: ServerAuthorizedToolContext,
): Promise<(BrowserFeatureFlagUser & { id: number }) | null> {
  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: { externalId: true, email: true, name: true, role: true },
  });
  if (!user || user.externalId !== context.user.externalId) return null;
  return {
    id: context.user.id,
    externalId: context.user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
  };
}

function toUsageQuery(input: UsageGetInput): URLSearchParams {
  const params = new URLSearchParams();
  if (input.scope !== undefined) params.set('scope', input.scope);
  if (input.teamId !== undefined) params.set('teamId', input.teamId);
  if (input.granularity !== undefined) {
    params.set('granularity', input.granularity);
  }
  if (input.start !== undefined) params.set('start', input.start);
  if (input.end !== undefined) params.set('end', input.end);
  if (input.userId !== undefined) params.set('userId', input.userId);
  if (input.groupBy !== undefined) params.set('groupBy', input.groupBy);
  return params;
}

function projectUsage(response: TeamUsageResponse): UsageGetOutput {
  const pipelineTotals = response.pipelines.reduce(
    (totals, pipeline) => ({
      pipelineCount: totals.pipelineCount + 1,
      runCount: totals.runCount + pipeline.runCount,
      turnCount: totals.turnCount + pipeline.turnCount,
      agentTimeMs: totals.agentTimeMs + pipeline.agentTimeMs,
      totalCostUsd: totals.totalCostUsd + pipeline.totalCostUsd,
      inputTokens: totals.inputTokens + pipeline.inputTokens,
      outputTokens: totals.outputTokens + pipeline.outputTokens,
    }),
    {
      pipelineCount: 0,
      runCount: 0,
      turnCount: 0,
      agentTimeMs: 0,
      totalCostUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  );

  return {
    scope: response.scope,
    teamId: response.teamId,
    range: {
      startIso: response.range.startIso,
      endIso: response.range.endIso,
      granularity: response.range.granularity,
    },
    filterUserId: response.filterUserId,
    headline: response.headline.map((card) => ({
      key: card.key,
      label: card.label,
      value: card.value,
      previousValue: card.previousValue,
      unit: card.unit,
    })),
    tokensByProvider: response.tokensByProvider.map((bucket) => ({
      bucketStartIso: bucket.bucketStartIso,
      key: bucket.key,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadInputTokens: bucket.cacheReadInputTokens,
      cacheCreationInputTokens: bucket.cacheCreationInputTokens,
    })),
    tokensByModel: response.tokensByModel.map((bucket) => ({
      bucketStartIso: bucket.bucketStartIso,
      key: bucket.key,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadInputTokens: bucket.cacheReadInputTokens,
      cacheCreationInputTokens: bucket.cacheCreationInputTokens,
    })),
    costByProvider: response.costByProvider.map((bucket) => ({
      bucketStartIso: bucket.bucketStartIso,
      key: bucket.key,
      totalCostUsd: bucket.totalCostUsd,
    })),
    costByModel: response.costByModel.map((bucket) => ({
      bucketStartIso: bucket.bucketStartIso,
      key: bucket.key,
      totalCostUsd: bucket.totalCostUsd,
    })),
    toolCategoryTotals: response.toolCategoryTotals.map((total) => ({
      toolCategory: total.toolCategory,
      total: total.total,
    })),
    eventTypeStatusCounts: response.eventTypeStatusCounts.map((count) => ({
      eventType: count.eventType,
      status: count.status,
      count: count.count,
    })),
    byUser: response.byUser.map((user) => ({
      userId: user.userId,
      userName: user.userName,
      impactScore: user.impactScore,
      totalCostUsd: user.totalCostUsd,
      inputTokens: user.inputTokens,
      outputTokens: user.outputTokens,
      turnCount: user.turnCount,
      prsMerged: user.prsMerged,
      pipelineRuns: user.pipelineRuns,
    })),
    impactByUser: response.impactByUser.map((bucket) => ({
      bucketStartIso: bucket.bucketStartIso,
      key: bucket.key,
      impactScore: bucket.impactScore,
    })),
    pipelines: pipelineTotals,
    mostExpensiveRuns: response.mostExpensiveRuns.map((run) => ({
      turnCount: run.turnCount,
      provider: run.provider,
      model: run.model,
      totalCostUsd: run.totalCostUsd,
      startedAtIso: run.startedAtIso,
      status: run.status,
      eventType: run.eventType,
      durationMs: run.durationMs,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
    })),
    ...(response.autoRoutingSavings === undefined
      ? {}
      : {
          autoRoutingSavings: {
            autoTurnCount: response.autoRoutingSavings.autoTurnCount,
            comparableTurnCount:
              response.autoRoutingSavings.comparableTurnCount,
            benchmarkEstimatedExecutionCostUsd:
              response.autoRoutingSavings.benchmarkEstimatedExecutionCostUsd,
            selectedExecutionCostUsd:
              response.autoRoutingSavings.selectedExecutionCostUsd,
            routingCostUsd: response.autoRoutingSavings.routingCostUsd,
            actualWithAutoCostUsd:
              response.autoRoutingSavings.actualWithAutoCostUsd,
            netEstimatedSavingsUsd:
              response.autoRoutingSavings.netEstimatedSavingsUsd,
            previousNetEstimatedSavingsUsd:
              response.autoRoutingSavings.previousNetEstimatedSavingsUsd,
          },
        }),
    ...(response.billedCost === undefined
      ? {}
      : {
          billedCost: {
            byBucket: response.billedCost.byBucket.map((bucket) => ({
              bucketStartIso: bucket.bucketStartIso,
              key: bucket.key,
              totalCostUsd: bucket.totalCostUsd,
            })),
            totalUsd: response.billedCost.totalUsd,
            previousTotalUsd: response.billedCost.previousTotalUsd,
            savingsUsd: response.billedCost.savingsUsd,
            plans: response.billedCost.plans.map((plan) => ({
              provider: plan.provider,
              planKey: plan.planKey,
              label: plan.label,
              accountCount: plan.accountCount,
              effectiveMonthlyUsd: plan.effectiveMonthlyUsd,
              monthsActive: plan.monthsActive,
              billedUsd: plan.billedUsd,
            })),
            unpricedAccountCount: response.billedCost.unpricedAccountCount,
          },
        }),
  };
}

/** Reads the authenticated user's organization usage, matching the browser route. */
export const usageGet = defineTool({
  name: 'usage_get',
  server: 'account',
  title: 'Organization usage',
  description:
    'Returns usage and cost statistics for an explicitly selected organization, including Personal usage where no team or member filters are requested.',
  group: 'usage',
  access: 'read',
  requiredScope: 'usage:read',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/usage-billing/usage-get.test.ts',
    testCase: 'projects the browser usage response into a safe MCP result',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: usageGetInputSchema,
  output: usageGetOutputSchema,
  run: async (input, context) => {
    const target = await resolveOrganizationTarget(
      context,
      input.organizationId,
      { access: 'read', minRole: null },
    );
    if (!target.ok) return target;

    try {
      const usageParams = parseTeamUsageParams(toUsageQuery(input));
      const featureIdentity = await loadBrowserFeatureIdentity(context);
      if (!featureIdentity) {
        return {
          ok: false,
          error: toolError('not_found', 'The account could not be found.'),
        };
      }
      const usage = await getTeamUsage(
        featureIdentity,
        target.organization.externalId,
        usageParams,
      );
      const output = projectUsage(usage);
      return {
        ok: true,
        output,
        text: `Usage statistics include ${output.pipelines.runCount} pipeline runs and ${output.mostExpensiveRuns.length} most-expensive runs.`,
      };
    } catch (error) {
      return { ok: false, error: mapUsageError(error) };
    }
  },
});
