import { createHash } from 'node:crypto';
import {
  AI_GATEWAYS_INCLUDE,
  gatewayActive,
  ownerGatewaySwitches,
  ownerGateways,
} from '@/lib/model-gateway/gateways';
import {
  personalGatewayConfig,
  personalGatewayKind,
} from '@/lib/model-gateway/service';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import {
  CANOPY_CAPABILITIES,
  type CanopyAccountResponse,
} from '@/lib/canopy-account';
import { MEMORY_SEARCH_CAPABILITY } from '@canopy/protocol';
import {
  MEMORY_SYNC_CAPABILITY,
  PROJECT_IDENTITY_CAPABILITY,
} from '@canopy/protocol/memory-sync';
import {
  normalizeModelGatewayBaseUrl,
  type CanopyOrgBillingState,
  type OrganizationModelGatewayConfig,
} from '@canopy/protocol/canopy-server';
import {
  isGuestPrincipal,
  organizationMemberships,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import {
  applyModelRoutingCapability,
  isModelRoutingEnabledForApiUser,
} from '@/lib/feature-flags/model-routing';
import {
  applyMemorySyncCapabilities,
  isMemorySyncEnabledForApiUser,
} from '@/lib/feature-flags/memory-sync';
import {
  toOrganizationApiItem,
  toOrganizationTeamApiItem,
} from '@/lib/canopy-entities';
import { resolveEnforcedSettingsForUser } from '@/lib/teams/team-service';
import { prisma } from '@/lib/prisma';
import { isMemorySearchAllowed } from '@/lib/memory/config';
import { createModelLibraryAccessResolver } from '@/lib/billing/model-library-access';
import { isModelLibraryRequiresPurchaseForApiUser } from '@/lib/feature-flags/model-library';
import { LEGACY_TEAMS_ENTITLED } from '@/lib/billing/legacy-wire-constants';

export const GUEST_EXCLUDED_CAPABILITIES: readonly string[] = [
  'organizations-v1',
  'teams-v1',
  'org-projects-v1',
  'org-member-code-projects-v1',
  'org-project-reclaim-v1',
  'org-shared-multi-repo-v1',
  MEMORY_SYNC_CAPABILITY,
  PROJECT_IDENTITY_CAPABILITY,
];

export interface BuildCanopyAccountResponseOptions {
  isGuest?: boolean;
}

export async function buildCanopyAccountResponseForApiUser(
  user: CurrentCanopyApiUser,
  options: BuildCanopyAccountResponseOptions = {},
): Promise<CanopyAccountResponse> {
  const [snapshot, personalModelLibrary] = await Promise.all([
    prisma.$transaction(
      async (tx) => {
        const [
          organizations,
          teams,
          enforcedSettings,
          personalOrganization,
          memberships,
        ] = await Promise.all([
          tx.organization.findMany({
            where: {
              users: { some: { userId: user.id } },
              ...VISIBLE_ORGANIZATION_WHERE,
            },
            include: {
              branding: { select: { logoUrl: true } },
              config: {
                select: {
                  allowExternalContainerSharing: true,
                  externalId: true,
                  modelGatewayBaseUrl: true,
                  modelGatewayModels: true,
                  modelGatewayEnforced: true,
                  enforceMemberModelGateway: true,
                  aiGateways: AI_GATEWAYS_INCLUDE,
                },
              },
            },
            orderBy: [{ name: 'asc' }, { externalId: 'asc' }],
          }),
          tx.organizationTeam.findMany({
            where: { id: { in: user.organizationTeamIds } },
            include: { organization: true },
            orderBy: [
              { organization: { name: 'asc' } },
              { name: 'asc' },
              { externalId: 'asc' },
            ],
          }),
          resolveEnforcedSettingsForUser(user.id, tx),
          tx.organization.findUnique({
            where: { personalOwnerUserId: user.id },
            select: {
              externalId: true,
              deletedAt: true,
              config: { include: { aiGateways: AI_GATEWAYS_INCLUDE } },
            },
          }),
          tx.organizationUser.findMany({
            where: {
              userId: user.id,
              organization: VISIBLE_ORGANIZATION_WHERE,
            },
            select: { organizationId: true, role: true },
          }),
        ]);
        return {
          organizations,
          teams,
          enforcedSettings,
          personalOrganization,
          organizationRoles: new Map(
            memberships.map((member) => [member.organizationId, member.role]),
          ),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    ),
    createModelLibraryAccessResolver(
      {
        id: user.id,
        isGuest: isGuestPrincipal(user) || options.isGuest === true,
      },
      () => isModelLibraryRequiresPurchaseForApiUser(user),
    )({ kind: 'personal' }),
  ]);
  const {
    organizations,
    teams,
    enforcedSettings,
    organizationRoles,
    personalOrganization,
  } = snapshot;
  const personalGateway =
    personalOrganization?.deletedAt === null
      ? personalGatewayConfig(
          personalOrganization.externalId,
          personalOrganization.config,
        )
      : null;
  const personalGatewayKindValue =
    personalOrganization?.deletedAt === null
      ? personalGatewayKind(personalOrganization.config)
      : null;

  const [modelRoutingEnabled, memorySyncEnabled] = await Promise.all([
    isModelRoutingEnabledForApiUser(user),
    isMemorySyncEnabledForApiUser(user),
  ]);

  const capabilities = applyMemorySyncCapabilities(
    applyModelRoutingCapability([...CANOPY_CAPABILITIES], modelRoutingEnabled),
    memorySyncEnabled,
  );
  const isGuest = options.isGuest ?? isGuestPrincipal(user);
  const effectiveCapabilities = isGuest
    ? capabilities.filter(
        (capability) => !GUEST_EXCLUDED_CAPABILITIES.includes(capability),
      )
    : capabilities;
  const memoryOrganizations = organizationMemberships(user).filter(
    (org) => org.id !== user.personalOrganizationId,
  );
  const orgBillingStates: CanopyOrgBillingState[] = organizations.map(
    (organization) => ({
      organizationId: organization.externalId,
      organizationName: organization.name,
      teamsEntitled: LEGACY_TEAMS_ENTITLED,
    }),
  );
  const memoryEligibility = await Promise.all(
    memoryOrganizations.map((organization) =>
      isMemorySearchAllowed(organization.id, organization.externalId),
    ),
  );
  const memorySearchOrganizationExternalIds = memoryOrganizations
    .filter((_organization, index) => memoryEligibility[index])
    .map((organization) => organization.externalId);
  const memorySearchOrganizationExternalId =
    memorySearchOrganizationExternalIds[0];
  const memorySearchEnabled = memorySearchOrganizationExternalId !== undefined;
  const conditionalCapabilities = memorySearchEnabled
    ? effectiveCapabilities
    : effectiveCapabilities.filter(
        (capability) => capability !== MEMORY_SEARCH_CAPABILITY,
      );

  const organizationModelGatewayConfigs: OrganizationModelGatewayConfig[] =
    organizations.map((organization) => {
      const baseUrl = normalizeModelGatewayBaseUrl(
        organization.config?.modelGatewayBaseUrl,
      );
      const offered = organization.config?.enforceMemberModelGateway === true;
      const gateways = ownerGateways('organization', organization.config);
      const defaultGateway = gateways[0];
      return {
        organizationId: organization.externalId,
        enabled:
          baseUrl !== null &&
          offered &&
          (defaultGateway === undefined ||
            gatewayActive('organization', defaultGateway, offered)),
        configured: baseUrl !== null,
        ...(baseUrl === null
          ? {}
          : { baseUrlFingerprint: baseUrlFingerprint(baseUrl) }),
        gateways: gateways.map((gateway) => ({
          gatewayId: gateway.gatewayId,
          enabled: gatewayActive('organization', gateway, offered),
          baseUrlFingerprint: baseUrlFingerprint(gateway.baseUrl),
        })),
      };
    });
  const personalGatewaySwitches = ownerGatewaySwitches(
    'personal',
    personalOrganization?.config,
  );
  const personalGateways =
    personalOrganization?.deletedAt === null
      ? ownerGateways('personal', personalOrganization.config)
      : [];
  const personalDefaultGatewayId = personalGateways[0]?.gatewayId;
  const personalModelGateways =
    personalOrganization?.deletedAt === null
      ? personalGateways
          .filter((gateway) => gateway.enabled)
          .map((gateway) => ({
            kind: 'model-gateway' as const,
            organizationId: personalOrganization.externalId,
            gatewayId: gateway.gatewayId,
            baseUrl: gateway.baseUrl,
            models: gateway.models.map((model) => ({
              ...model,
              supportedThinkingLevels: [...model.supportedThinkingLevels],
            })),
            enforced: personalGatewaySwitches.onlyThisGateway,
            promptCachePassthrough:
              personalGatewaySwitches.promptCachePassthrough,
            ...(gateway.kind ? { gatewayKind: gateway.kind } : {}),
            ...(gateway.displayName
              ? { displayName: gateway.displayName }
              : {}),
          }))
      : undefined;
  const personalGatewayBaseUrl = personalGateway?.baseUrl ?? null;

  return {
    ...(personalOrganization?.deletedAt === null
      ? {
          personalOrganizationId: personalOrganization.externalId,
          personalModelGatewayConfig: {
            organizationId: personalOrganization.externalId,
            enabled:
              personalGatewayBaseUrl !== null &&
              personalGateway?.enabled === true,
            baseUrl: personalGatewayBaseUrl,
          },
        }
      : {}),
    organizationModelGatewayConfigs,
    ...(personalModelGateways === undefined ? {} : { personalModelGateways }),
    ...(personalGateway?.enabled && personalGateway.baseUrl
      ? {
          personalModelGateway: {
            kind: 'model-gateway',
            organizationId: personalGateway.organizationId,
            baseUrl: personalGateway.baseUrl,
            models: personalGateway.models,
            enforced: personalGateway.onlyThisGateway,
            promptCachePassthrough: personalGateway.promptCachePassthrough,
            ...(personalGatewayKindValue
              ? { gatewayKind: personalGatewayKindValue }
              : {}),
            ...(personalGateway.displayName
              ? { displayName: personalGateway.displayName }
              : {}),
            ...(personalDefaultGatewayId
              ? { gatewayId: personalDefaultGatewayId }
              : {}),
          },
        }
      : {}),
    account: {
      modelLibrary: personalModelLibrary,
      id: user.externalId,
      name: user.name,
      email: user.email,
      role: user.role,
      ...(typeof user.image === 'string' && user.image.trim().length > 0
        ? { image: user.image }
        : {}),
    },
    capabilities: conditionalCapabilities,
    organizations: organizations.map((organization) =>
      toOrganizationApiItem(
        organization,
        organizationRoles.get(organization.id) ?? null,
      ),
    ),
    teams: teams.map(toOrganizationTeamApiItem),
    enforcedSettings,
    ...(orgBillingStates.length > 0 ? { orgBillingStates } : {}),
    ...(memorySearchEnabled
      ? {
          memorySearchOrganizationExternalId,
          memorySearchOrganizationExternalIds,
        }
      : {}),
  };
}

function baseUrlFingerprint(baseUrl: string): string {
  return createHash('sha256').update(baseUrl).digest('hex');
}
