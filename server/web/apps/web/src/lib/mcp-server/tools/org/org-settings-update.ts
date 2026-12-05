import {
  getOrganizationConfig,
  updateOrganizationConfig,
} from '@/lib/teams/team-service';
import { resolveOrgEntitlements } from '@/lib/billing/entitlements';
import {
  ENFORCED_SYNC_SCOPE_KEYS,
  enforcementCoverageFromCapabilities,
} from '@/lib/teams/types';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { toolSuccessResult } from '../../tool-errors';
import {
  ORGANIZATION_TARGET_RESOLVER,
  resolveOrgWrite,
  organizationConfirmationTarget,
} from './common';
import type { ServerAuthorizedToolContext } from '../../types';
import { mapOrganizationWriteError } from './member-write-common';
import {
  organizationSettingsServicePatch,
  organizationSettingsUpdateInputSchema,
  organizationSettingsUpdateOutput,
  organizationSettingsUpdateOutputSchema,
  type OrganizationSettingsUpdateInput,
  type OrganizationSettingsUpdateOutput,
} from './org-write-settings';

const messages = {
  invalidArgument: 'The organization settings are invalid.',
  forbidden: 'A higher organization role is required to change these settings.',
  notFound: 'This organization was not found.',
  conflict:
    'The organization settings could not be changed because they changed concurrently.',
  internal: 'The organization settings could not be changed.',
};

async function prepareOrganizationSettingsUpdate(
  input: OrganizationSettingsUpdateInput,
  context: ServerAuthorizedToolContext,
) {
  try {
    const resolved = await resolveOrgWrite(context, input.organizationId, {
      minRole: 'ADMIN',
    });
    if (!resolved.ok) return resolved;
    return {
      ok: true as const,
      resolvedTargets: [organizationConfirmationTarget(resolved.organization)],
    };
  } catch (error) {
    return {
      ok: false as const,
      error: mapOrganizationWriteError(error, messages),
    };
  }
}

/**
 * Whether a stored scope is what `updateOrganizationConfig` writes for the
 * requested one. A legacy-shaped null keeps an existing prohibition, and a
 * prohibition-aware null under enforcement becomes a prohibition on a covered
 * scope.
 */
function enforcedScopeMatches(
  requested: boolean | null,
  stored: boolean | null,
  prohibitionAware: boolean,
  coveredUnderEnforcement: boolean,
): boolean {
  if (requested !== null) return stored === requested;
  if (!prohibitionAware) return stored === null || stored === false;
  return stored === (coveredUnderEnforcement ? false : null);
}

/** Updates the supported organization config fields without exposing D8 policy. */
export const orgSettingsUpdate = defineTool({
  name: 'org_settings_update',
  server: 'account',
  title: 'Change organization settings',
  description:
    'Updates usage visibility, sharing outside the organization, public links for shared artifacts, or enforced member settings for an organization you administer. Turning public artifact links off pauses existing links without deleting them. Outside-agent access is not part of this tool.',
  group: 'org',
  access: 'write',
  requiredScope: 'org:write',
  minOrganizationRole: 'ADMIN',
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'settings',
    action: 'Change organization settings',
    effects: [
      'Updates usage visibility, sharing, public artifact links or enforced member settings.',
    ],
    targetResolvers: [ORGANIZATION_TARGET_RESOLVER],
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
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/org/org-settings-update.test.ts',
    testCase:
      'matches the organization config PATCH route and normalized service arguments',
  },
  shippingPreconditions: [],
  shippingSlice: 'S4',
  input: organizationSettingsUpdateInputSchema,
  output: organizationSettingsUpdateOutputSchema,
  prepare: prepareOrganizationSettingsUpdate,
  reconcile: async (input, context) => {
    try {
      const resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
      if (!resolved.ok) return null;

      const config = await getOrganizationConfig(
        { id: context.user.id },
        resolved.organization.externalId,
      );
      const patch = organizationSettingsServicePatch(input);
      if (
        (input.usageStatsMinRole !== undefined &&
          config.usageStatsMinRole !== patch.usageStatsMinRole) ||
        (input.allowExternalContainerSharing !== undefined &&
          config.allowExternalContainerSharing !==
            patch.allowExternalContainerSharing) ||
        (input.allowPublicArtifactSharing !== undefined &&
          config.allowPublicArtifactSharing !==
            patch.allowPublicArtifactSharing) ||
        (input.enforceMemberDataSharing !== undefined &&
          config.enforceMemberDataSharing !== patch.enforceMemberDataSharing) ||
        (input.enforceMemberModelPolicy !== undefined &&
          config.enforceMemberModelPolicy !== patch.enforceMemberModelPolicy) ||
        (input.blockedModelIds !== undefined &&
          JSON.stringify(config.blockedModelIds) !==
            JSON.stringify(patch.blockedModelIds)) ||
        (input.reviewedModelIds !== undefined &&
          JSON.stringify(config.reviewedModelIds) !==
            JSON.stringify(patch.reviewedModelIds)) ||
        (input.enforceMemberModelGateway !== undefined &&
          config.enforceMemberModelGateway !==
            patch.enforceMemberModelGateway) ||
        (input.modelGatewayDisplayName !== undefined &&
          config.modelGatewayDisplayName !== patch.modelGatewayDisplayName) ||
        (input.modelGatewayBaseUrl !== undefined &&
          config.modelGatewayBaseUrl !== patch.modelGatewayBaseUrl) ||
        (input.modelGatewayKind !== undefined &&
          (config.modelGatewayKind ?? null) !== patch.modelGatewayKind) ||
        (input.modelGatewayModels !== undefined &&
          JSON.stringify(config.modelGatewayModels) !==
            JSON.stringify(patch.modelGatewayModels)) ||
        (input.modelGatewayEnforced !== undefined &&
          config.modelGatewayEnforced !== patch.modelGatewayEnforced) ||
        (input.modelGatewayPromptCachePassthrough !== undefined &&
          config.modelGatewayPromptCachePassthrough !==
            patch.modelGatewayPromptCachePassthrough)
      ) {
        return null;
      }
      if (patch.enforcedSync !== undefined) {
        // The PATCH replaces all four scopes, and the service can store a requested null as false.
        const coverage =
          patch.prohibitionAware && patch.enforceMemberDataSharing === true
            ? enforcementCoverageFromCapabilities(
                (await resolveOrgEntitlements(resolved.organization.externalId))
                  .capabilities,
              )
            : null;
        for (const key of ENFORCED_SYNC_SCOPE_KEYS) {
          if (
            !enforcedScopeMatches(
              patch.enforcedSync[key],
              config.enforcedSync[key],
              patch.prohibitionAware,
              coverage?.[key] === true,
            )
          ) {
            return null;
          }
        }
      }

      const output = organizationSettingsUpdateOutputSchema.safeParse(
        organizationSettingsUpdateOutput(config),
      );
      if (!output.success) return null;
      return toolSuccessResult(
        output.data,
        'The organization settings were updated.',
      );
    } catch {
      return null;
    }
  },
  run: async (
    input: OrganizationSettingsUpdateInput,
    context,
  ): Promise<ToolServiceOutcome<OrganizationSettingsUpdateOutput>> => {
    let resolved;
    try {
      resolved = await resolveOrgWrite(context, input.organizationId, {
        minRole: 'ADMIN',
      });
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
    if (!resolved.ok) return resolved;

    try {
      const config = await updateOrganizationConfig(
        { id: context.user.id },
        resolved.organization.externalId,
        organizationSettingsServicePatch(input),
      );
      return {
        ok: true,
        output: organizationSettingsUpdateOutput(config),
        text: 'The organization settings were updated.',
      };
    } catch (error) {
      return { ok: false, error: mapOrganizationWriteError(error, messages) };
    }
  },
});
