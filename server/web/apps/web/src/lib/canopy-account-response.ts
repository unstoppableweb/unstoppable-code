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

/**
 * Capabilities withheld from guest (anonymous) accounts. This is the primary
 * guardrail lever for guest mode: because gated features check
 * `capabilities.includes(...)`, dropping the teams/org capabilities blocks
 * guests from those surfaces everywhere with no per-feature code.
 *
 * `llm-proxy-v1` is deliberately NOT withheld, but note precisely what that
 * does and does not mean (ECW-9091): the capability is **advertised, not
 * enforced**. Nothing reads it as a gate today — the two forward routes
 * (`/api/v1/llm-proxy/anthropic`, `/api/v1/llm-proxy/openai/responses`) admit a
 * request purely on `resolveBillingSource` finding a funded ledger, and
 * the retired free-plan credit drip was issued with no `isAnonymous` check.
 * So withholding it never actually blocked guest spend, and restoring it
 * does not newly enable any. It is listed here only so the advertised
 * capability set matches what a guest can really do; the real guest-abuse
 * controls are the credit balance itself and the mint-time IP limiter in
 * `lib/desktop-auth/guest-rate-limit.ts`. If this capability is ever made a
 * genuine gate, revisit that decision here rather than assuming this list
 * already enforces it.
 */
export const GUEST_EXCLUDED_CAPABILITIES: readonly string[] = [
  'organizations-v1',
  'teams-v1',
  // Organization projects need a real organization membership; a guest has
  // none, so the capability is withheld.
  'org-projects-v1',
  'org-member-code-projects-v1',
  'org-project-reclaim-v1',
  'org-shared-multi-repo-v1',
  // A guest account lives on one device, so there is nothing to sync to.
  MEMORY_SYNC_CAPABILITY,
  PROJECT_IDENTITY_CAPABILITY,
];

export interface BuildCanopyAccountResponseOptions {
  /**
   * Force the guest capability trim on/off. When omitted, guest status is
   * derived from the authenticated principal via the shared `isGuestPrincipal`
   * predicate, so callers cannot accidentally leak the excluded capabilities by
   * forgetting to pass this. Only set it to override that default (e.g.
   * mint-time, where the `CurrentCanopyApiUser` is synthesized with
   * `apiKeySource: 'GUEST'` anyway).
   */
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

  // One concurrency point for everything that depends only on `user`.
  // `/account` is the desktop's hot refresh path, so nothing here may
  // serialize behind anything else here.
  const [modelRoutingEnabled, memorySyncEnabled] = await Promise.all([
    isModelRoutingEnabledForApiUser(user),
    isMemorySyncEnabledForApiUser(user),
  ]);

  // Portal is retired (CAN-5986). `portal-v1` left the capability list in
  // CAN-7216, so a desktop that predates the retirement never starts a Portal
  // session: it checks the account capabilities before the well-known list.
  // Organization projects (CAN-611) are in `CANOPY_CAPABILITIES` for every
  // account; the guest trim below withholds them from guests.
  // Cloud memory sync (CAN-5179) and its project identity (CAN-5189) are
  // minted together, only while their one rollout flag is on; the guest trim
  // below withholds both from guests either way.
  const capabilities = applyMemorySyncCapabilities(
    applyModelRoutingCapability([...CANOPY_CAPABILITIES], modelRoutingEnabled),
    memorySyncEnabled,
  );
  // Derive guest status from the authenticated principal unless the caller
  // explicitly overrides it. This makes the guardrail apply everywhere an
  // account response is built (including `GET /account` account refreshes),
  // not just at mint time — a guest key that refreshes its account must never
  // receive the excluded capabilities back.
  const isGuest = options.isGuest ?? isGuestPrincipal(user);
  const effectiveCapabilities = isGuest
    ? capabilities.filter(
        (capability) => !GUEST_EXCLUDED_CAPABILITIES.includes(capability),
      )
    : capabilities;
  // Memberships are ordered deterministically (stable orderBy in
  // getCurrentCanopyApiUser), so the eligible memory-org list advertised here,
  // and its deprecated first-entry field, are consistent across
  // requests/instances for multi-org members. Matching on the
  // paired (id, externalId) structure avoids trusting a shared array index.
  const memoryOrganizations = organizationMemberships(user).filter(
    (org) => org.id !== user.personalOrganizationId,
  );
  // One entry per org the user belongs to, keyed by externalId. Every
  // organization holds team features, so no org is ever reported lapsed; the
  // entries stay on the wire for shipped desktops, which gate org features on
  // `teamsEntitled`.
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
  // Every org the user may search (CAN-3457). The desktop searches only the
  // org that owns the chat's work and requires it to appear in this list, so
  // advertising one org per account would silently route every chat to it.
  const memorySearchOrganizationExternalIds = memoryOrganizations
    .filter((_organization, index) => memoryEligibility[index])
    .map((organization) => organization.externalId);
  // Deprecated single-org field for desktops that predate the list: keeps
  // today's value (the first eligible org in `memoryOrganizations` order).
  const memorySearchOrganizationExternalId =
    // eslint-disable-next-line no-restricted-syntax -- Remove this compatibility field after desktop versions that predate the organization list are unsupported.
    memorySearchOrganizationExternalIds[0];
  const memorySearchEnabled = memorySearchOrganizationExternalId !== undefined;
  const conditionalCapabilities = memorySearchEnabled
    ? effectiveCapabilities
    : effectiveCapabilities.filter(
        (capability) => capability !== MEMORY_SEARCH_CAPABILITY,
      );

  // Shipped desktops read `personalModelGateway` as "on" and every org's
  // enforced policy as "on", so off and removed both drop those. These fields
  // tell the two apart, letting a desktop keep keys while a gateway is off and
  // delete them once it is removed or moved. An organization's URL reaches only
  // members it offers the gateway to, so its entry carries a fingerprint.
  // `gateways` lists every gateway, the default first (CAN-10011); the
  // fields beside it keep describing the default for older desktops.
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
  // Every switched-on Personal gateway, the default first (CAN-10011).
  // `personalModelGateway` stays the default for older desktops.
  const personalGatewaySwitches = ownerGatewaySwitches(
    'personal',
    personalOrganization?.config,
  );
  const personalGateways =
    personalOrganization?.deletedAt === null
      ? ownerGateways('personal', personalOrganization.config)
      : [];
  // Desktops read the list only when its first entry has the same gatewayId
  // as `personalModelGateway`, so the default must carry its id.
  // `ownerGateways` merges the legacy columns `personalModelGateway` is built
  // from into its first gateway, so that gateway's id names what it describes.
  // `personalModelGateway` is sent only while that gateway is on, and then the
  // switched-on list below starts with it too.
  const personalDefaultGatewayId = personalGateways[0]?.gatewayId;
  // Undefined, not empty, without a Personal organization: desktops read an
  // absent list as an older server.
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

/** A gateway URL as members who aren't offered it see it: its SHA-256. */
function baseUrlFingerprint(baseUrl: string): string {
  return createHash('sha256').update(baseUrl).digest('hex');
}
