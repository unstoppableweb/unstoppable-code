import { recordSharedContainerOwnerDeparture } from '@/lib/shared-containers/owner-departure-service';
import {
  revokeSharedArtifactGrantsOnOrganizationDeparture,
  revokeSharedArtifactGrantsOnOrganizationRoleChange,
  revokeSharedArtifactGrantsOnTeamDeparture,
} from '@/lib/shared-artifacts/departure';
import {
  validateGatewayState,
  parseGatewayModels,
  gatewayRevision,
} from '@/lib/model-gateway/validation';
import {
  nextAiGatewayKind,
  parseAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import { clearCloudGatewayKeyRows } from '@/lib/model-gateway/cloud-key-clear';
import {
  revokeOutsideLiveShares,
  sweepOutsideLiveShares,
} from '@/lib/live-share/live-share-organization';
import {
  AI_GATEWAYS_INCLUDE,
  assertOwnerGatewayRules,
  gatewayActive,
  legacyDefaultWrite,
  legacyMirrorColumns,
  ownerGateways,
  saveOwnerGatewayRows,
  validateLegacyMirror,
  type AiGatewayRow,
} from '@/lib/model-gateway/gateways';
import {
  organizationBotModes,
  type OrganizationBotModes,
} from './organization-bot-modes';
import { normalizeName } from './organization-name';
import {
  assertNotPersonalOrganization,
  VISIBLE_ORGANIZATION_WHERE,
  visibleMembershipWhere,
} from './personal-organization';
import { invalidateModelPolicyForUser } from '@/lib/model-policy/model-policy-cache';
import { randomUUID } from 'node:crypto';
import type {
  CanopyOrgEnforcedSettings,
  ModelGatewayEnforcedPolicy,
  ModelGatewayModel,
  TelemetryEnforcedScopeMap,
} from '@canopy/protocol';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol';
import { DEFAULT_COWORK_WORKSPACE_NAME } from '@canopy/protocol/ui-labels';
import {
  isBotModeAbove,
  parseBotMode,
  type BotMode,
} from '@canopy/protocol/bots';
import { trialEndFrom } from '@/lib/billing/catalog';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { stageMembershipInclusions } from '@/lib/oauth-server/organization-inclusions';
import {
  EXTERNAL_AGENT_ACCESS_TO_WIRE,
  externalAgentAccessFromWire,
  type OrganizationExternalAgentAccessWire,
} from '@/lib/oauth-server/organization-reach';
import { resolveOrgEntitlements } from '@/lib/billing/entitlements';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { createOrgCoworkDefinition } from '@/lib/tracked-workspaces/org-cowork-definition';
import {
  isWriteConflict,
  runSerializableWrite as runPrismaSerializableWrite,
  SERIALIZABLE,
} from '@/lib/prisma-serializable';
import { isUuid } from '@/lib/uuid';
import {
  Prisma,
  type BillingSubscriptionStatus,
} from '../../../generated/client';
import { detachCascadingCustomSkillsFromCollections } from './skill-cascade';
import {
  TeamServiceError,
  assertNotLastOwner,
  canAssignRole,
  canEditOrg,
  canEditOrgEnforcedSettings,
  canEditUsageStatsConfig,
  canManageMembers,
  canManageSubTeams,
  canRemoveMember,
  canViewUsageStats,
} from './team-permissions';
import {
  ENFORCED_SYNC_SCOPE_KEYS,
  FULL_ENFORCEMENT_COVERAGE,
  enforcementCoverageFromCapabilities,
  isOrganizationRole,
  isScopeRequired,
  MODEL_POLICY_CAPABILITY,
  MODEL_GATEWAY_CAPABILITY,
  type EnforcedSyncScopeKey,
  type EnforcedSyncScopes,
  type EnforcementScopeCoverage,
  type OrganizationBrandingDetail,
  type OrganizationConfigDetail,
  type OrganizationDetail,
  type OrganizationGitHubConnectionDetail,
  type OrganizationMember,
  type OrganizationRole,
  type OrganizationSubTeam,
  type OrganizationSummary,
} from './types';

export { TeamServiceError } from './team-permissions';

const log = loggerFor('teams/team-service');

const DEFAULT_USAGE_STATS_MIN_ROLE: OrganizationRole = 'ADMIN';

const DEFAULT_ENFORCED_SYNC: EnforcedSyncScopes = {
  transcripts: null,
  plans: null,
  metadata: null,
  summaries: null,
};

export {
  canForceEnableUncoveredScopes,
  ENFORCE_SHARING_CAPABILITY_BY_SCOPE,
  FULL_ENFORCEMENT_COVERAGE,
  enforcementCoverageFromCapabilities,
  isScopeRequired,
  type EnforcedSyncScopeKey,
  type EnforcementScopeCoverage,
} from './types';

const SCOPE_LABEL: Readonly<Record<EnforcedSyncScopeKey, string>> = {
  metadata: 'usage metadata',
  plans: 'plans',
  summaries: 'session summaries',
  transcripts: 'transcripts',
};

export async function resolveEnforcementCoverageForOrg(
  orgExternalId: string,
): Promise<EnforcementScopeCoverage> {
  const entitlements = await resolveOrgEntitlements(orgExternalId);
  return enforcementCoverageFromCapabilities(entitlements.capabilities);
}

export async function resolveEnforcementCoverageForOrgs(
  orgExternalIds: Iterable<string>,
): Promise<Map<string, EnforcementScopeCoverage>> {
  const unique = [...new Set(orgExternalIds)];
  const resolved = await Promise.all(
    unique.map(async (orgExternalId) => {
      const coverage = await resolveEnforcementCoverageForOrg(orgExternalId);
      return [orgExternalId, coverage] as const;
    }),
  );
  return new Map(resolved);
}

export async function resolveUsageStatsMinRole(
  orgInternalId: number,
  client: Pick<
    Prisma.TransactionClient,
    'organizationConfig' | 'organizationUser'
  > = prisma,
): Promise<OrganizationRole> {
  const config = await client.organizationConfig.findUnique({
    where: { organizationId: orgInternalId },
    select: { usageStatsMinRole: true },
  });
  return config?.usageStatsMinRole ?? DEFAULT_USAGE_STATS_MIN_ROLE;
}

export interface OrgEnforcedConfigState extends OrganizationBotModes {
  externalAgentAccess: OrganizationExternalAgentAccessWire;
  allowExternalContainerSharing: boolean;
  allowExternalLiveSharing: boolean;
  allowPublicArtifactSharing: boolean;
  enforceMemberDataSharing: boolean;
  enforceMemberModelPolicy: boolean;
  blockedModelIds: string[];
  reviewedModelIds: string[];
  enforceMemberModelGateway: boolean;
  modelGatewayDisplayName?: string | null;
  modelGatewayRevision?: string;
  modelGatewayBaseUrl: string | null;
  modelGatewayKind?: AiGatewayKind;
  modelGatewayModels: ModelGatewayModel[];
  modelGatewayEnforced: boolean;
  modelGatewayPromptCachePassthrough: boolean;
  enforcedSync: EnforcedSyncScopes;
  prohibitMemberProductAnalytics: boolean;
  prohibitMemberErrorReports: boolean;
  prohibitMemberSessionReplay: boolean;
  prohibitMemberActiveUseSignal: boolean;
  prohibitMemberFeatureFlagIdentity: boolean;
}

export async function resolveOrgEnforcedConfig(
  orgInternalId: number,
  client: Pick<
    Prisma.TransactionClient,
    'organizationConfig' | 'organizationUser'
  > = prisma,
): Promise<OrgEnforcedConfigState> {
  const config = await client.organizationConfig.findUnique({
    where: { organizationId: orgInternalId },
    select: {
      externalAgentAccess: true,
      allowExternalContainerSharing: true,
      allowExternalLiveSharing: true,
      allowPublicArtifactSharing: true,
      enforceMemberDataSharing: true,
      enforceMemberModelPolicy: true,
      blockedModelIds: true,
      reviewedModelIds: true,
      enforceMemberModelGateway: true,
      modelGatewayDisplayName: true,
      modelGatewayBaseUrl: true,
      modelGatewayKind: true,
      modelGatewayModels: true,
      modelGatewayEnforced: true,
      modelGatewayPromptCachePassthrough: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
      prohibitMemberProductAnalytics: true,
      prohibitMemberErrorReports: true,
      prohibitMemberSessionReplay: true,
      prohibitMemberActiveUseSignal: true,
      prohibitMemberFeatureFlagIdentity: true,
      botDefaultMode: true,
      botMaxMode: true,
    },
  });
  if (!config) {
    return {
      externalAgentAccess: 'allowed',
      allowExternalContainerSharing: false,
      allowExternalLiveSharing: true,
      allowPublicArtifactSharing: false,
      enforceMemberDataSharing: false,
      enforceMemberModelPolicy: false,
      blockedModelIds: [],
      reviewedModelIds: [],
      enforceMemberModelGateway: false,
      modelGatewayDisplayName: null,
      modelGatewayBaseUrl: null,
      modelGatewayModels: [],
      modelGatewayEnforced: false,
      modelGatewayPromptCachePassthrough: true,
      enforcedSync: { ...DEFAULT_ENFORCED_SYNC },
      prohibitMemberProductAnalytics: false,
      prohibitMemberErrorReports: false,
      prohibitMemberSessionReplay: false,
      prohibitMemberActiveUseSignal: false,
      prohibitMemberFeatureFlagIdentity: false,
      ...organizationBotModes(config),
    };
  }
  return {
    externalAgentAccess:
      EXTERNAL_AGENT_ACCESS_TO_WIRE[config.externalAgentAccess ?? 'ALLOWED'],
    allowExternalContainerSharing:
      config.allowExternalContainerSharing === true,
    allowExternalLiveSharing: config.allowExternalLiveSharing !== false,
    allowPublicArtifactSharing: config.allowPublicArtifactSharing === true,
    enforceMemberDataSharing: config.enforceMemberDataSharing === true,
    enforceMemberModelPolicy: config.enforceMemberModelPolicy === true,
    blockedModelIds: config.blockedModelIds ?? [],
    reviewedModelIds: config.reviewedModelIds ?? [],
    enforceMemberModelGateway: config.enforceMemberModelGateway === true,
    modelGatewayDisplayName: config.modelGatewayDisplayName ?? null,
    modelGatewayBaseUrl: config.modelGatewayBaseUrl ?? null,
    ...storedGatewayKindField(config),
    modelGatewayModels:
      parseGatewayModels(config.modelGatewayModels ?? []) ?? [],
    modelGatewayEnforced: config.modelGatewayEnforced === true,
    modelGatewayPromptCachePassthrough:
      config.modelGatewayPromptCachePassthrough !== false,
    enforcedSync: {
      transcripts: config.enforceSyncTranscripts ?? null,
      plans: config.enforceSyncPlans ?? null,
      metadata: config.enforceSyncMetadata ?? null,
      summaries: config.enforceSyncSummaries ?? null,
    },
    prohibitMemberProductAnalytics:
      config.prohibitMemberProductAnalytics === true,
    prohibitMemberErrorReports: config.prohibitMemberErrorReports === true,
    prohibitMemberSessionReplay: config.prohibitMemberSessionReplay === true,
    prohibitMemberActiveUseSignal:
      config.prohibitMemberActiveUseSignal === true,
    prohibitMemberFeatureFlagIdentity:
      config.prohibitMemberFeatureFlagIdentity === true,
    ...organizationBotModes(config),
  };
}

export async function resolveEnforcedSyncForOrg(
  orgInternalId: number,
): Promise<EnforcedSyncScopes> {
  const state = await resolveOrgEnforcedConfig(orgInternalId);
  return state.enforcedSync;
}

export async function resolveBrandingForOrg(
  orgInternalId: number,
): Promise<OrganizationBrandingDetail> {
  const branding = await prisma.organizationBranding.findUnique({
    where: { organizationId: orgInternalId },
    select: { logoUrl: true },
  });
  return { logoUrl: branding?.logoUrl ?? null };
}

function storedGatewayKindField(config: {
  readonly modelGatewayBaseUrl: string | null;
  readonly modelGatewayKind?: string | null;
}): { modelGatewayKind?: AiGatewayKind } {
  const kind = config.modelGatewayBaseUrl
    ? parseAiGatewayKind(config.modelGatewayKind)
    : null;
  return kind ? { modelGatewayKind: kind } : {};
}

export interface OrgEnforcedConfigColumns {
  enforceMemberDataSharing: boolean;
  enforceMemberModelPolicy: boolean;
  blockedModelIds: string[];
  reviewedModelIds: string[];
  enforceMemberModelGateway: boolean;
  modelGatewayDisplayName?: string | null;
  modelGatewayRevision?: string;
  modelGatewayBaseUrl: string | null;
  modelGatewayKind?: string | null;
  modelGatewayModels: unknown;
  modelGatewayEnforced: boolean;
  modelGatewayPromptCachePassthrough?: boolean;
  enforceSyncTranscripts: boolean | null;
  enforceSyncPlans: boolean | null;
  enforceSyncMetadata: boolean | null;
  enforceSyncSummaries: boolean | null;
  prohibitMemberProductAnalytics?: boolean;
  prohibitMemberErrorReports?: boolean;
  prohibitMemberSessionReplay?: boolean;
  prohibitMemberActiveUseSignal?: boolean;
  prohibitMemberFeatureFlagIdentity?: boolean;
  externalId?: string;
  aiGateways?: readonly AiGatewayRow[];
}

export const ORG_ENFORCED_CONFIG_SELECT = {
  externalId: true,
  aiGateways: AI_GATEWAYS_INCLUDE,
  enforceMemberDataSharing: true,
  enforceMemberModelPolicy: true,
  blockedModelIds: true,
  reviewedModelIds: true,
  enforceMemberModelGateway: true,
  modelGatewayDisplayName: true,
  modelGatewayBaseUrl: true,
  modelGatewayKind: true,
  modelGatewayModels: true,
  modelGatewayEnforced: true,
  modelGatewayPromptCachePassthrough: true,
  useModelGatewayInCloudChats: true,
  enforceSyncTranscripts: true,
  enforceSyncPlans: true,
  enforceSyncMetadata: true,
  enforceSyncSummaries: true,
  prohibitMemberProductAnalytics: true,
  prohibitMemberErrorReports: true,
  prohibitMemberSessionReplay: true,
  prohibitMemberActiveUseSignal: true,
  prohibitMemberFeatureFlagIdentity: true,
} as const;

function organizationGatewayPolicies(
  columns: OrgEnforcedConfigColumns,
): ModelGatewayEnforcedPolicy[] {
  const shared = {
    enforced: columns.modelGatewayEnforced === true,
    promptCachePassthrough:
      columns.modelGatewayPromptCachePassthrough !== false,
  };
  if (columns.aiGateways === undefined) {
    const baseUrl = columns.modelGatewayBaseUrl ?? '';
    const { modelGatewayKind: gatewayKind } = storedGatewayKindField(columns);
    return [
      {
        kind: 'model-gateway',
        ...(gatewayKind ? { gatewayKind } : {}),
        ...(columns.modelGatewayDisplayName
          ? { displayName: columns.modelGatewayDisplayName }
          : {}),
        baseUrl: normalizeModelGatewayBaseUrl(baseUrl) ?? baseUrl,
        models: parseGatewayModels(columns.modelGatewayModels) ?? [],
        ...shared,
      },
    ];
  }
  const offered = columns.enforceMemberModelGateway === true;
  return ownerGateways('organization', columns)
    .filter((gateway) => gatewayActive('organization', gateway, offered))
    .map((gateway) => ({
      kind: 'model-gateway',
      gatewayId: gateway.gatewayId,
      ...(gateway.kind ? { gatewayKind: gateway.kind } : {}),
      ...(gateway.displayName ? { displayName: gateway.displayName } : {}),
      baseUrl: gateway.baseUrl,
      models: gateway.models.map((model) => ({
        ...model,
        supportedThinkingLevels: [...model.supportedThinkingLevels],
      })),
      ...shared,
    }));
}

export function buildOrgEnforcedSettings(
  orgExternalId: string,
  orgName: string,
  columns: OrgEnforcedConfigColumns | null | undefined,
  coverage: EnforcementScopeCoverage = FULL_ENFORCEMENT_COVERAGE,
): CanopyOrgEnforcedSettings | null {
  if (!columns) {
    return null;
  }
  const policies: CanopyOrgEnforcedSettings['policies'] = [];
  if (columns.enforceMemberDataSharing === true) {
    const scopes: TelemetryEnforcedScopeMap = {
      transcripts: isScopeRequired(
        columns.enforceSyncTranscripts,
        'transcripts',
        coverage,
      ),
      plans: isScopeRequired(columns.enforceSyncPlans, 'plans', coverage),
      metadata: isScopeRequired(
        columns.enforceSyncMetadata,
        'metadata',
        coverage,
      ),
      summaries: isScopeRequired(
        columns.enforceSyncSummaries,
        'summaries',
        coverage,
      ),
    };
    const prohibitedScopes: TelemetryEnforcedScopeMap = {
      transcripts: columns.enforceSyncTranscripts === false,
      plans: columns.enforceSyncPlans === false,
      metadata: columns.enforceSyncMetadata === false,
      summaries: columns.enforceSyncSummaries === false,
    };
    policies.push({ kind: 'telemetry-sync', scopes, prohibitedScopes });
  }
  if (columns.enforceMemberModelPolicy === true) {
    policies.push({
      kind: 'model-policy',
      blockedModelIds: columns.blockedModelIds,
      reviewedModelIds: columns.reviewedModelIds,
    });
  }
  if (
    columns.enforceMemberModelGateway === true &&
    typeof columns.modelGatewayBaseUrl === 'string' &&
    Array.isArray(columns.modelGatewayModels)
  ) {
    for (const gateway of organizationGatewayPolicies(columns)) {
      policies.push(gateway);
    }
  }
  const usageDataProhibited = {
    productAnalytics: columns.prohibitMemberProductAnalytics === true,
    errorReports: columns.prohibitMemberErrorReports === true,
    sessionReplay: columns.prohibitMemberSessionReplay === true,
    activeUseSignal: columns.prohibitMemberActiveUseSignal === true,
    featureFlagIdentity: columns.prohibitMemberFeatureFlagIdentity === true,
  };
  if (Object.values(usageDataProhibited).some(Boolean)) {
    policies.push({ kind: 'usage-data', prohibited: usageDataProhibited });
  }
  if (policies.length === 0) {
    return null;
  }
  return {
    organizationId: orgExternalId,
    organizationName: orgName,
    policies,
  };
}

export async function resolveEnforcedSettingsForUser(
  userId: number,
  client: Pick<Prisma.TransactionClient, 'organizationUser'> = prisma,
): Promise<CanopyOrgEnforcedSettings[]> {
  const memberships = await client.organizationUser.findMany({
    where: visibleMembershipWhere(userId),
    select: {
      organization: {
        select: {
          externalId: true,
          name: true,
          config: { select: ORG_ENFORCED_CONFIG_SELECT },
        },
      },
    },
  });

  const coverageByOrg = await resolveEnforcementCoverageForOrgs(
    memberships
      .filter((membership) =>
        hasAnyEnforcementConfigured(membership.organization.config),
      )
      .map((membership) => membership.organization.externalId),
  );

  const result: CanopyOrgEnforcedSettings[] = [];
  for (const membership of memberships) {
    const org = membership.organization;
    const coverage =
      coverageByOrg.get(org.externalId) ?? FULL_ENFORCEMENT_COVERAGE;
    const entry = buildOrgEnforcedSettings(
      org.externalId,
      org.name,
      org.config,
      coverage,
    );
    if (entry) {
      result.push(entry);
    }
  }
  return result;
}

export async function resolveEnforcedSettingsForOrganization(
  organizationId: number,
): Promise<CanopyOrgEnforcedSettings[]> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      externalId: true,
      name: true,
      config: { select: ORG_ENFORCED_CONFIG_SELECT },
    },
  });
  if (!organization) return [];
  const entry = buildOrgEnforcedSettings(
    organization.externalId,
    organization.name,
    organization.config,
  );
  return entry ? [entry] : [];
}

function hasAnyEnforcementConfigured(
  columns: OrgEnforcedConfigColumns | null | undefined,
): boolean {
  if (!columns) {
    return false;
  }
  return (
    columns.enforceMemberDataSharing === true ||
    columns.enforceMemberModelPolicy === true ||
    columns.enforceMemberModelGateway === true ||
    columns.enforceSyncTranscripts !== null ||
    columns.enforceSyncPlans !== null ||
    columns.enforceSyncMetadata !== null ||
    columns.enforceSyncSummaries !== null
  );
}

export interface ProhibitedTelemetryScopes {
  transcripts: boolean;
  plans: boolean;
  metadata: boolean;
  summaries: boolean;
}

export const NO_PROHIBITED_TELEMETRY_SCOPES: ProhibitedTelemetryScopes = {
  transcripts: false,
  plans: false,
  metadata: false,
  summaries: false,
};

export async function resolveProhibitedTelemetryScopesForOrganization(
  organizationId: number,
): Promise<ProhibitedTelemetryScopes> {
  const config = await prisma.organizationConfig.findUnique({
    where: { organizationId },
    select: {
      enforceMemberDataSharing: true,
      enforceSyncTranscripts: true,
      enforceSyncPlans: true,
      enforceSyncMetadata: true,
      enforceSyncSummaries: true,
    },
  });
  if (!config || config.enforceMemberDataSharing !== true) {
    return { ...NO_PROHIBITED_TELEMETRY_SCOPES };
  }
  return {
    transcripts: config.enforceSyncTranscripts === false,
    plans: config.enforceSyncPlans === false,
    metadata: config.enforceSyncMetadata === false,
    summaries: config.enforceSyncSummaries === false,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

export interface ResolvedMembership {
  personalOwnerUserId: number | null;
  isPersonal: boolean;
  orgId: number;
  orgName: string;
  orgExternalId: string;
  role: OrganizationRole;
}

export async function requireMembership(
  userId: number,
  orgExternalId: string,
  client: Pick<
    Prisma.TransactionClient,
    'organizationConfig' | 'organizationUser'
  > = prisma,
): Promise<ResolvedMembership> {
  if (!isUuid(orgExternalId)) {
    throw new TeamServiceError(404, 'Organization not found');
  }

  const membership = await client.organizationUser.findFirst({
    where: {
      userId,
      organization: { externalId: orgExternalId, deletedAt: null },
    },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
          externalId: true,
          personalOwnerUserId: true,
        },
      },
    },
  });

  if (!membership) {
    throw new TeamServiceError(404, 'Organization not found');
  }

  return {
    personalOwnerUserId: membership.organization.personalOwnerUserId ?? null,
    isPersonal: membership.organization.personalOwnerUserId != null,
    orgId: membership.organization.id,
    orgName: membership.organization.name,
    orgExternalId: membership.organization.externalId,
    role: membership.role,
  };
}

export async function resolveOrgMember(
  orgInternalId: number,
  memberExternalId: string,
): Promise<{ userId: number; role: OrganizationRole }> {
  if (!isUuid(memberExternalId)) {
    throw new TeamServiceError(404, 'Member not found');
  }

  const member = await prisma.organizationUser.findFirst({
    where: {
      organizationId: orgInternalId,
      user: { externalId: memberExternalId },
    },
    include: { user: { select: { id: true } } },
  });

  if (!member) {
    throw new TeamServiceError(404, 'Member not found');
  }

  return { userId: member.user.id, role: member.role };
}

export async function getMemberJoinedAt(
  orgExternalId: string,
  memberExternalId: string,
): Promise<Date> {
  if (!isUuid(orgExternalId)) {
    throw new TeamServiceError(404, 'Organization not found');
  }
  if (!isUuid(memberExternalId)) {
    throw new TeamServiceError(404, 'Member not found');
  }

  const member = await prisma.organizationUser.findFirst({
    where: {
      organization: { externalId: orgExternalId },
      user: { externalId: memberExternalId },
    },
    select: { createdAt: true },
  });

  if (!member) {
    throw new TeamServiceError(404, 'Member not found');
  }

  return member.createdAt;
}

export async function resolveSubTeam(
  orgInternalId: number,
  teamExternalId: string,
  client: Pick<Prisma.TransactionClient, 'organizationTeam'> = prisma,
): Promise<{ id: number }> {
  if (!isUuid(teamExternalId)) {
    throw new TeamServiceError(404, 'Sub-team not found');
  }

  const team = await client.organizationTeam.findFirst({
    where: { organizationId: orgInternalId, externalId: teamExternalId },
    select: { id: true },
  });

  if (!team) {
    throw new TeamServiceError(404, 'Sub-team not found');
  }

  return team;
}

export async function resolveTeamMemberUserIds(
  teamInternalId: number,
): Promise<number[]> {
  const rows = await prisma.organizationTeamUser.findMany({
    where: { organizationTeamId: teamInternalId },
    select: { userId: true },
  });
  return rows.map((row) => row.userId);
}

function countOwners(
  tx: Prisma.TransactionClient,
  orgInternalId: number,
): Promise<number> {
  return tx.organizationUser.count({
    where: { organizationId: orgInternalId, role: 'OWNER' },
  });
}

async function runSerializableWrite(
  write: (tx: Prisma.TransactionClient) => Promise<void>,
  conflictMessage: string,
): Promise<void> {
  try {
    await runPrismaSerializableWrite(write);
  } catch (error) {
    if (isWriteConflict(error)) {
      throw new TeamServiceError(409, conflictMessage);
    }
    throw error;
  }
}

async function buildDetail(
  orgInternalId: number,
  viewerUserId: number,
): Promise<OrganizationDetail> {
  const org = await prisma.organization.findUnique({
    where: { id: orgInternalId },
    include: {
      users: {
        include: {
          user: {
            select: {
              id: true,
              externalId: true,
              name: true,
              email: true,
              image: true,
            },
          },
        },
      },
      organizationTeams: {
        include: { users: { select: { userId: true } } },
      },
      githubConnection: { select: { accountLogin: true, status: true } },
      branding: { select: { logoUrl: true } },
    },
  });

  if (!org) {
    throw new TeamServiceError(404, 'Organization not found');
  }

  const subTeamIdsByUserId = new Map<number, string[]>();
  for (const team of org.organizationTeams) {
    for (const teamUser of team.users) {
      const existing = subTeamIdsByUserId.get(teamUser.userId);
      if (existing) {
        existing.push(team.externalId);
      } else {
        subTeamIdsByUserId.set(teamUser.userId, [team.externalId]);
      }
    }
  }

  const members: OrganizationMember[] = org.users
    .map((membership) => ({
      id: membership.user.externalId,
      name: membership.nameOverride ?? membership.user.name,
      email: membership.user.email,
      image: membership.imageOverride ?? membership.user.image ?? null,
      role: membership.role,
      subTeamIds: subTeamIdsByUserId.get(membership.userId) ?? [],
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const subTeams: OrganizationSubTeam[] = org.organizationTeams
    .map((team) => ({
      id: team.externalId,
      name: team.name,
      memberCount: team.users.length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const viewer = org.users.find(
    (membership) => membership.userId === viewerUserId,
  );
  if (!viewer) {
    throw new TeamServiceError(404, 'Organization not found');
  }

  const [usageStatsMinRole, enforcedConfig] = await Promise.all([
    resolveUsageStatsMinRole(orgInternalId),
    resolveOrgEnforcedConfig(orgInternalId),
  ]);

  const githubConnection: OrganizationGitHubConnectionDetail =
    org.githubConnection && org.githubConnection.status === 'ACTIVE'
      ? { connected: true, accountLogin: org.githubConnection.accountLogin }
      : { connected: false, accountLogin: null };

  return {
    isPersonal: org.personalOwnerUserId != null,
    id: org.externalId,
    name: org.name,
    viewerRole: viewer.role,
    members,
    subTeams,
    usageStatsMinRole,
    canViewUsageStats: canViewUsageStats(viewer.role, usageStatsMinRole),
    logoUrl: org.branding?.logoUrl ?? null,
    githubConnection,
    enforcedSync: enforcedConfig.enforcedSync,
    enforceMemberDataSharing: enforcedConfig.enforceMemberDataSharing,
    allowExternalContainerSharing: enforcedConfig.allowExternalContainerSharing,
    allowPublicArtifactSharing: enforcedConfig.allowPublicArtifactSharing,
  };
}

function modelPolicySettingsIds(ids: readonly string[]): string[] {
  return [
    ...new Set(
      ids.map((id) => (id === 'gpt-6.1-terra' ? 'openai/gpt-6.1-terra' : id)),
    ),
  ];
}

function modelPolicyStoredIds(
  ids: readonly string[],
  previous: readonly string[],
): string[] {
  const aliases = ['gpt-6.1-terra', 'openai/gpt-6.1-terra'];
  if (aliases.some((id) => previous.includes(id) && !ids.includes(id))) {
    return ids.filter((id) => !aliases.includes(id));
  }
  const stored = [...ids];
  if (aliases.some((id) => stored.includes(id))) {
    for (const id of aliases) {
      if (!stored.includes(id)) stored.push(id);
    }
  }
  return stored;
}

export async function getOrganizationConfig(
  user: { id: number },
  orgId: string,
): Promise<OrganizationConfigDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  const [usageStatsMinRole, enforcedConfig] = await Promise.all([
    resolveUsageStatsMinRole(membership.orgId),
    resolveOrgEnforcedConfig(membership.orgId),
  ]);
  return {
    usageStatsMinRole,
    externalAgentAccess: enforcedConfig.externalAgentAccess,
    applicable: true,
    allowExternalContainerSharing: enforcedConfig.allowExternalContainerSharing,
    allowExternalLiveSharing: enforcedConfig.allowExternalLiveSharing,
    allowPublicArtifactSharing: enforcedConfig.allowPublicArtifactSharing,
    enforceMemberDataSharing: enforcedConfig.enforceMemberDataSharing,
    enforceMemberModelPolicy: enforcedConfig.enforceMemberModelPolicy,
    blockedModelIds: enforcedConfig.blockedModelIds,
    reviewedModelIds: enforcedConfig.reviewedModelIds,
    enforceMemberModelGateway: enforcedConfig.enforceMemberModelGateway,
    modelGatewayDisplayName: enforcedConfig.modelGatewayDisplayName ?? null,
    modelGatewayRevision: gatewayRevision(enforcedConfig),
    modelGatewayBaseUrl: enforcedConfig.modelGatewayBaseUrl,
    modelGatewayKind: enforcedConfig.modelGatewayKind ?? null,
    modelGatewayModels: enforcedConfig.modelGatewayModels,
    modelGatewayEnforced: enforcedConfig.modelGatewayEnforced,
    modelGatewayPromptCachePassthrough:
      enforcedConfig.modelGatewayPromptCachePassthrough,
    enforcedSync: enforcedConfig.enforcedSync,
    prohibitMemberProductAnalytics:
      enforcedConfig.prohibitMemberProductAnalytics,
    prohibitMemberErrorReports: enforcedConfig.prohibitMemberErrorReports,
    prohibitMemberSessionReplay: enforcedConfig.prohibitMemberSessionReplay,
    prohibitMemberActiveUseSignal: enforcedConfig.prohibitMemberActiveUseSignal,
    prohibitMemberFeatureFlagIdentity:
      enforcedConfig.prohibitMemberFeatureFlagIdentity,
    botDefaultMode: enforcedConfig.botDefaultMode,
    botMaxMode: enforcedConfig.botMaxMode,
  };
}

type ModelPolicyState = Pick<
  OrgEnforcedConfigState,
  'enforceMemberModelPolicy' | 'blockedModelIds' | 'reviewedModelIds'
>;

type ModelGatewayState = Pick<
  OrgEnforcedConfigState,
  | 'enforceMemberModelGateway'
  | 'modelGatewayBaseUrl'
  | 'modelGatewayKind'
  | 'modelGatewayModels'
  | 'modelGatewayEnforced'
  | 'modelGatewayPromptCachePassthrough'
>;

function modelGatewayRequiresCapability(
  current: ModelGatewayState,
  next: ModelGatewayState,
): boolean {
  if (!next.enforceMemberModelGateway) return false;
  if (!current.enforceMemberModelGateway) return true;
  if (next.modelGatewayBaseUrl !== current.modelGatewayBaseUrl) return true;
  if ((next.modelGatewayKind ?? null) !== (current.modelGatewayKind ?? null))
    return true;
  if (
    next.modelGatewayPromptCachePassthrough !==
    current.modelGatewayPromptCachePassthrough
  ) {
    return true;
  }
  if (!current.modelGatewayEnforced && next.modelGatewayEnforced) return true;
  const currentById = new Map(
    current.modelGatewayModels.map((model) => [model.id, model] as const),
  );
  if (
    current.modelGatewayEnforced &&
    next.modelGatewayModels.length !== current.modelGatewayModels.length
  ) {
    return true;
  }
  return next.modelGatewayModels.some((model) => {
    const currentModel = currentById.get(model.id);
    return (
      currentModel === undefined ||
      JSON.stringify(currentModel) !== JSON.stringify(model)
    );
  });
}

function modelPolicyTightens(
  current: ModelPolicyState,
  next: ModelPolicyState,
): boolean {
  if (!next.enforceMemberModelPolicy) {
    return false;
  }
  if (!current.enforceMemberModelPolicy) {
    return true;
  }
  const currentBlocked = new Set(
    modelPolicySettingsIds(current.blockedModelIds),
  );
  if (
    modelPolicySettingsIds(next.blockedModelIds).some(
      (id) => !currentBlocked.has(id),
    )
  ) {
    return true;
  }
  const nextReviewed = new Set(modelPolicySettingsIds(next.reviewedModelIds));
  return modelPolicySettingsIds(current.reviewedModelIds).some(
    (id) => !nextReviewed.has(id),
  );
}

const UNKNOWN_BOT_MODE = 'Choose one of the Bot modes.';

function readBotModeInput(input: {
  botDefaultMode?: string | null;
  botMaxMode?: string | null;
}): { botDefaultMode?: BotMode | null; botMaxMode?: BotMode | null } {
  const read = (value: string | null | undefined) => {
    if (value === undefined || value === null) return value;
    const mode = parseBotMode(value);
    if (mode === undefined) throw new TeamServiceError(400, UNKNOWN_BOT_MODE);
    return mode;
  };
  return {
    botDefaultMode: read(input.botDefaultMode),
    botMaxMode: read(input.botMaxMode),
  };
}

export async function updateOrganizationConfig(
  user: { id: number },
  orgId: string,
  input: {
    usageStatsMinRole?: OrganizationRole;
    externalAgentAccess?: OrganizationExternalAgentAccessWire;
    allowExternalContainerSharing?: boolean;
    allowExternalLiveSharing?: boolean;
    allowPublicArtifactSharing?: boolean;
    enforceMemberDataSharing?: boolean;
    enforceMemberModelPolicy?: boolean;
    blockedModelIds?: string[];
    reviewedModelIds?: string[];
    enforceMemberModelGateway?: boolean;
    modelGatewayDisplayName?: string | null;
    expectedModelGatewayRevision?: string;
    modelGatewayBaseUrl?: string | null;
    modelGatewayKind?: AiGatewayKind | null;
    modelGatewayModels?: ModelGatewayModel[];
    modelGatewayEnforced?: boolean;
    modelGatewayPromptCachePassthrough?: boolean;
    enforcedSync?: EnforcedSyncScopes;
    prohibitMemberProductAnalytics?: boolean;
    prohibitMemberErrorReports?: boolean;
    prohibitMemberSessionReplay?: boolean;
    prohibitMemberActiveUseSignal?: boolean;
    prohibitMemberFeatureFlagIdentity?: boolean;
    botDefaultMode?: string | null;
    botMaxMode?: string | null;
    prohibitionAware?: boolean;
  },
): Promise<OrganizationConfigDetail> {
  if (
    input.modelGatewayDisplayName !== undefined ||
    input.expectedModelGatewayRevision !== undefined
  ) {
    const { requireGatewaySettings } =
      await import('@/lib/model-gateway/service');
    await requireGatewaySettings(user.id);
  }
  let liveShareSweepOrganizationId: number | null = null;
  const detail = await runPrismaSerializableWrite(async (tx) => {
    liveShareSweepOrganizationId = null;
    const initialMembership = await requireMembership(user.id, orgId, tx);
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${initialMembership.orgId} FOR UPDATE`;
    await tx.$queryRaw`SELECT user_id FROM organization_users WHERE organization_id = ${initialMembership.orgId} AND user_id = ${user.id} FOR UPDATE`;
    const membership = await requireMembership(user.id, orgId, tx);
    assertNotPersonalOrganization(membership);
    if (
      input.externalAgentAccess !== undefined &&
      membership.role !== 'OWNER'
    ) {
      throw new TeamServiceError(
        403,
        'Only an organization owner can change outside agent access',
      );
    }
    const touchesUsageData =
      input.prohibitMemberProductAnalytics !== undefined ||
      input.prohibitMemberErrorReports !== undefined ||
      input.prohibitMemberSessionReplay !== undefined ||
      input.prohibitMemberActiveUseSignal !== undefined ||
      input.prohibitMemberFeatureFlagIdentity !== undefined;
    const hasPolicyConfigInput =
      input.usageStatsMinRole !== undefined ||
      input.allowExternalContainerSharing !== undefined ||
      input.allowExternalLiveSharing !== undefined ||
      input.allowPublicArtifactSharing !== undefined ||
      input.enforceMemberDataSharing !== undefined ||
      input.enforceMemberModelPolicy !== undefined ||
      input.blockedModelIds !== undefined ||
      input.reviewedModelIds !== undefined ||
      input.enforceMemberModelGateway !== undefined ||
      input.modelGatewayDisplayName !== undefined ||
      input.modelGatewayBaseUrl !== undefined ||
      input.modelGatewayKind !== undefined ||
      input.modelGatewayModels !== undefined ||
      input.modelGatewayEnforced !== undefined ||
      input.modelGatewayPromptCachePassthrough !== undefined ||
      input.enforcedSync !== undefined ||
      input.botDefaultMode !== undefined ||
      input.botMaxMode !== undefined;
    const hasOrdinaryConfigInput = hasPolicyConfigInput || touchesUsageData;
    const d8OnlyPatch =
      input.externalAgentAccess !== undefined && !hasOrdinaryConfigInput;
    if (!d8OnlyPatch && !canEditUsageStatsConfig(membership.role)) {
      throw new TeamServiceError(
        403,
        'You do not have permission to edit usage settings',
      );
    }
    if (
      input.usageStatsMinRole !== undefined &&
      !isOrganizationRole(input.usageStatsMinRole)
    ) {
      throw new TeamServiceError(400, 'Invalid role');
    }
    const botModeInput = readBotModeInput(input);

    const enforcedSync = input.enforcedSync;
    const enforceMemberDataSharing = input.enforceMemberDataSharing;
    const touchesDataSharing =
      enforcedSync !== undefined || enforceMemberDataSharing !== undefined;
    const touchesModelPolicy =
      input.enforceMemberModelPolicy !== undefined ||
      input.blockedModelIds !== undefined ||
      input.reviewedModelIds !== undefined;
    const touchesModelGateway =
      input.enforceMemberModelGateway !== undefined ||
      input.modelGatewayDisplayName !== undefined ||
      input.modelGatewayBaseUrl !== undefined ||
      input.modelGatewayKind !== undefined ||
      input.modelGatewayModels !== undefined ||
      input.modelGatewayEnforced !== undefined ||
      input.modelGatewayPromptCachePassthrough !== undefined;
    const touchesEnforcement =
      touchesDataSharing || touchesModelPolicy || touchesModelGateway;
    const touchesExternalSharing =
      input.allowExternalContainerSharing !== undefined ||
      input.allowExternalLiveSharing !== undefined;
    const touchesPublicArtifactSharing =
      input.allowPublicArtifactSharing !== undefined;
    if (
      (touchesEnforcement ||
        touchesExternalSharing ||
        touchesPublicArtifactSharing ||
        touchesUsageData) &&
      !canEditOrgEnforcedSettings(membership.role)
    ) {
      throw new TeamServiceError(
        403,
        'You do not have permission to edit data sharing settings',
      );
    }

    const current = await resolveOrgEnforcedConfig(membership.orgId, tx);
    if (
      input.expectedModelGatewayRevision !== undefined &&
      input.expectedModelGatewayRevision !== gatewayRevision(current)
    ) {
      throw new TeamServiceError(
        409,
        'AI gateway settings changed. Reload before saving.',
        { code: 'stale_revision' },
      );
    }
    const nextModelGatewayDisplayName =
      input.modelGatewayDisplayName === undefined
        ? (current.modelGatewayDisplayName ?? null)
        : input.modelGatewayDisplayName;
    const nextExternalAgentAccess =
      input.externalAgentAccess === undefined
        ? current.externalAgentAccess
        : input.externalAgentAccess;
    const nextEnforceMemberDataSharing =
      enforceMemberDataSharing ?? current.enforceMemberDataSharing;
    const nextAllowExternalContainerSharing =
      input.allowExternalContainerSharing ??
      current.allowExternalContainerSharing;
    const nextAllowExternalLiveSharing =
      input.allowExternalLiveSharing ?? current.allowExternalLiveSharing;
    const nextAllowPublicArtifactSharing =
      input.allowPublicArtifactSharing ?? current.allowPublicArtifactSharing;
    const nextEnforceMemberModelPolicy =
      input.enforceMemberModelPolicy ?? current.enforceMemberModelPolicy;
    const nextBlockedModelIds = modelPolicyStoredIds(
      input.blockedModelIds ?? current.blockedModelIds,
      current.blockedModelIds,
    );
    const nextReviewedModelIds = modelPolicyStoredIds(
      input.reviewedModelIds ?? current.reviewedModelIds,
      current.reviewedModelIds,
    );
    const nextEnforceMemberModelGateway =
      input.enforceMemberModelGateway ?? current.enforceMemberModelGateway;
    const nextModelGatewayBaseUrl =
      input.modelGatewayBaseUrl === undefined
        ? current.modelGatewayBaseUrl
        : input.modelGatewayBaseUrl;
    const nextModelGatewayModels =
      input.modelGatewayModels ?? current.modelGatewayModels;
    const nextModelGatewayEnforced =
      input.modelGatewayEnforced ?? current.modelGatewayEnforced;
    const nextModelGatewayPromptCachePassthrough =
      input.modelGatewayPromptCachePassthrough ??
      current.modelGatewayPromptCachePassthrough;
    const nextScopes: EnforcedSyncScopes = enforcedSync
      ? { ...enforcedSync }
      : { ...current.enforcedSync };
    const nextUsageData = {
      prohibitMemberProductAnalytics:
        input.prohibitMemberProductAnalytics ??
        current.prohibitMemberProductAnalytics,
      prohibitMemberErrorReports:
        input.prohibitMemberErrorReports ?? current.prohibitMemberErrorReports,
      prohibitMemberSessionReplay:
        input.prohibitMemberSessionReplay ??
        current.prohibitMemberSessionReplay,
      prohibitMemberActiveUseSignal:
        input.prohibitMemberActiveUseSignal ??
        current.prohibitMemberActiveUseSignal,
      prohibitMemberFeatureFlagIdentity:
        input.prohibitMemberFeatureFlagIdentity ??
        current.prohibitMemberFeatureFlagIdentity,
    };
    const nextBotModes = {
      botDefaultMode:
        botModeInput.botDefaultMode === undefined
          ? current.botDefaultMode
          : botModeInput.botDefaultMode,
      botMaxMode:
        botModeInput.botMaxMode === undefined
          ? current.botMaxMode
          : botModeInput.botMaxMode,
    };
    const touchesBotModes =
      botModeInput.botDefaultMode !== undefined ||
      botModeInput.botMaxMode !== undefined;
    if (
      touchesBotModes &&
      nextBotModes.botDefaultMode !== null &&
      nextBotModes.botMaxMode !== null &&
      isBotModeAbove(nextBotModes.botDefaultMode, nextBotModes.botMaxMode)
    ) {
      throw new TeamServiceError(
        400,
        "The default Bot mode can't be higher than the highest mode members can use. Choose a lower default or a higher maximum.",
      );
    }

    const validatedGateway = validateGatewayState({
      enforceMemberModelGateway: false,
      modelGatewayBaseUrl: nextModelGatewayBaseUrl,
      modelGatewayModels: nextModelGatewayModels,
      modelGatewayDisplayName: nextModelGatewayDisplayName,
    });
    const nextModelGatewayKind = nextAiGatewayKind(
      {
        baseUrl:
          input.modelGatewayBaseUrl === undefined
            ? undefined
            : validatedGateway.baseUrl,
        kind: input.modelGatewayKind,
      },
      current.modelGatewayBaseUrl,
      current.modelGatewayKind ?? null,
      validatedGateway.baseUrl,
    );
    const gatewayStore = touchesModelGateway
      ? await tx.organizationConfig.findUnique({
          where: { organizationId: membership.orgId },
          select: { externalId: true, aiGateways: AI_GATEWAYS_INCLUDE },
        })
      : null;
    const nextGateways = touchesModelGateway
      ? legacyDefaultWrite(
          ownerGateways(
            'organization',
            {
              ...current,
              ...(gatewayStore ?? {}),
            },
            { strict: true },
          ),
          {
            baseUrl: validatedGateway.baseUrl,
            displayName: validatedGateway.displayName,
            kind: nextModelGatewayKind,
            models: validatedGateway.models,
            enabled:
              input.enforceMemberModelGateway === true &&
              !current.enforceMemberModelGateway
                ? true
                : undefined,
          },
        )
      : [];
    if (
      touchesModelGateway &&
      input.enforceMemberModelGateway === true &&
      nextGateways.length === 0
    )
      throw new TeamServiceError(
        400,
        'An enabled AI gateway requires a URL and at least one model.',
      );
    const keepsOtherGateways =
      validatedGateway.baseUrl === null && nextGateways.length > 0;
    const gatewayOwnerLevel = keepsOtherGateways
      ? {
          enforceMemberModelGateway: current.enforceMemberModelGateway,
          modelGatewayEnforced: current.modelGatewayEnforced,
          modelGatewayPromptCachePassthrough:
            current.modelGatewayPromptCachePassthrough,
        }
      : {
          enforceMemberModelGateway: nextEnforceMemberModelGateway,
          modelGatewayEnforced: nextModelGatewayEnforced,
          modelGatewayPromptCachePassthrough:
            nextModelGatewayPromptCachePassthrough,
        };
    const gatewayMirror = legacyMirrorColumns(
      'organization',
      nextGateways,
      gatewayOwnerLevel.enforceMemberModelGateway,
    );
    if (touchesModelGateway) {
      assertOwnerGatewayRules(
        'organization',
        nextGateways,
        gatewayOwnerLevel.enforceMemberModelGateway,
      );
      validateLegacyMirror(
        'organization',
        nextGateways,
        gatewayOwnerLevel.enforceMemberModelGateway,
      );
    }
    const savedGateway = touchesModelGateway
      ? {
          ...gatewayOwnerLevel,
          ...gatewayMirror,
          modelGatewayKind: parseAiGatewayKind(gatewayMirror.modelGatewayKind),
          modelGatewayEnforced:
            gatewayMirror.modelGatewayBaseUrl === null
              ? false
              : gatewayOwnerLevel.modelGatewayEnforced,
        }
      : {
          enforceMemberModelGateway: current.enforceMemberModelGateway,
          modelGatewayDisplayName: current.modelGatewayDisplayName ?? null,
          modelGatewayBaseUrl: current.modelGatewayBaseUrl,
          modelGatewayKind: current.modelGatewayKind ?? null,
          modelGatewayModels: current.modelGatewayModels,
          modelGatewayEnforced: current.modelGatewayEnforced,
          modelGatewayPromptCachePassthrough:
            current.modelGatewayPromptCachePassthrough,
        };

    if (touchesEnforcement) {
      const entitlements = await resolveOrgEntitlements(orgId);
      const coverage = enforcementCoverageFromCapabilities(
        entitlements.capabilities,
      );
      if (
        modelPolicyTightens(current, {
          enforceMemberModelPolicy: nextEnforceMemberModelPolicy,
          blockedModelIds: nextBlockedModelIds,
          reviewedModelIds: nextReviewedModelIds,
        }) &&
        !entitlements.capabilities.includes(MODEL_POLICY_CAPABILITY)
      ) {
        throw new TeamServiceError(
          403,
          'Your plan does not include model policy enforcement',
        );
      }
      if (
        modelGatewayRequiresCapability(current, {
          enforceMemberModelGateway: nextEnforceMemberModelGateway,
          modelGatewayBaseUrl: nextModelGatewayBaseUrl,
          ...(nextModelGatewayKind
            ? { modelGatewayKind: nextModelGatewayKind }
            : {}),
          modelGatewayModels: nextModelGatewayModels,
          modelGatewayEnforced: nextModelGatewayEnforced,
          modelGatewayPromptCachePassthrough:
            nextModelGatewayPromptCachePassthrough,
        }) &&
        !entitlements.capabilities.includes(MODEL_GATEWAY_CAPABILITY)
      ) {
        throw new TeamServiceError(
          403,
          'Your plan does not include an AI gateway',
        );
      }
      if (touchesDataSharing) {
        for (const key of ENFORCED_SYNC_SCOPE_KEYS) {
          if (
            enforcedSync !== undefined &&
            input.prohibitionAware !== true &&
            nextScopes[key] === null &&
            current.enforcedSync[key] === false
          ) {
            nextScopes[key] = false;
          }
          if (coverage[key]) {
            if (
              enforcedSync !== undefined &&
              input.prohibitionAware === true &&
              nextEnforceMemberDataSharing &&
              nextScopes[key] === null
            ) {
              nextScopes[key] = false;
            }
            continue;
          }
          if (nextScopes[key] !== current.enforcedSync[key]) {
            throw new TeamServiceError(
              403,
              `Your plan does not include data sharing enforcement for ${SCOPE_LABEL[key]}`,
            );
          }
        }
      }
    }

    const roleColumns =
      input.usageStatsMinRole !== undefined
        ? { usageStatsMinRole: input.usageStatsMinRole }
        : {};
    const externalSharingColumns = {
      ...(input.allowExternalContainerSharing !== undefined
        ? { allowExternalContainerSharing: nextAllowExternalContainerSharing }
        : {}),
      ...(input.allowExternalLiveSharing !== undefined
        ? { allowExternalLiveSharing: nextAllowExternalLiveSharing }
        : {}),
      ...(touchesPublicArtifactSharing
        ? { allowPublicArtifactSharing: nextAllowPublicArtifactSharing }
        : {}),
    };
    const externalAgentAccessColumns =
      input.externalAgentAccess !== undefined
        ? {
            externalAgentAccess: externalAgentAccessFromWire(
              input.externalAgentAccess,
            ),
          }
        : {};
    const usageDataColumns = touchesUsageData ? nextUsageData : {};
    const botModeColumns = {
      ...(botModeInput.botDefaultMode !== undefined
        ? { botDefaultMode: botModeInput.botDefaultMode }
        : {}),
      ...(botModeInput.botMaxMode !== undefined
        ? { botMaxMode: botModeInput.botMaxMode }
        : {}),
    };
    const enforcedColumns = touchesEnforcement
      ? {
          enforceMemberDataSharing: nextEnforceMemberDataSharing,
          enforceSyncTranscripts: nextScopes.transcripts,
          enforceSyncPlans: nextScopes.plans,
          enforceSyncMetadata: nextScopes.metadata,
          enforceSyncSummaries: nextScopes.summaries,
          enforceMemberModelPolicy: nextEnforceMemberModelPolicy,
          blockedModelIds: nextBlockedModelIds,
          reviewedModelIds: nextReviewedModelIds,
          ...(touchesModelGateway
            ? {
                ...savedGateway,
                modelGatewayModels: gatewayMirror.modelGatewayModels,
              }
            : {}),
        }
      : {};

    await tx.organizationConfig.upsert({
      where: { organizationId: membership.orgId },
      create: {
        organizationId: membership.orgId,
        ...roleColumns,
        ...externalAgentAccessColumns,
        ...externalSharingColumns,
        ...enforcedColumns,
        ...usageDataColumns,
        ...botModeColumns,
      },
      update: {
        ...roleColumns,
        ...externalAgentAccessColumns,
        ...externalSharingColumns,
        ...enforcedColumns,
        ...usageDataColumns,
        ...botModeColumns,
      },
    });
    if (current.allowExternalLiveSharing && !nextAllowExternalLiveSharing) {
      await revokeOutsideLiveShares(membership.orgId, tx);
      liveShareSweepOrganizationId = membership.orgId;
    }
    if (touchesModelGateway) {
      const removedGateways = await saveOwnerGatewayRows(
        tx,
        membership.orgId,
        gatewayStore?.aiGateways ?? [],
        nextGateways,
      );
      await clearCloudGatewayKeyRows(tx, membership.orgId, removedGateways);
    }
    if (!d8OnlyPatch) invalidateModelPolicyForUser();

    if (touchesEnforcement) {
      await invalidateProhibitedScopesForOrganization(membership.orgId);
    }

    const resolvedUsageStatsMinRole =
      input.usageStatsMinRole ??
      (await resolveUsageStatsMinRole(membership.orgId, tx));

    return {
      usageStatsMinRole: resolvedUsageStatsMinRole,
      externalAgentAccess: nextExternalAgentAccess,
      applicable: true,
      allowExternalContainerSharing: nextAllowExternalContainerSharing,
      allowExternalLiveSharing: nextAllowExternalLiveSharing,
      allowPublicArtifactSharing: nextAllowPublicArtifactSharing,
      enforceMemberDataSharing: nextEnforceMemberDataSharing,
      enforceMemberModelPolicy: nextEnforceMemberModelPolicy,
      blockedModelIds: nextBlockedModelIds,
      reviewedModelIds: nextReviewedModelIds,
      ...savedGateway,
      enforcedSync: nextScopes,
      ...nextUsageData,
      ...nextBotModes,
      modelGatewayRevision: gatewayRevision({
        ...current,
        ...savedGateway,
        modelGatewayKind: savedGateway.modelGatewayKind ?? undefined,
      }),
    };
  });
  if (liveShareSweepOrganizationId !== null) {
    await sweepOutsideLiveShares(liveShareSweepOrganizationId);
  }
  return detail;
}

async function invalidateProhibitedScopesForOrganization(
  orgInternalId: number,
): Promise<void> {
  const { invalidateProhibitedTelemetryScopesForOrganization } =
    await import('@/lib/telemetry/telemetry-service');
  invalidateProhibitedTelemetryScopesForOrganization(orgInternalId);
}

export async function createOrganization(
  user: { id: number },
  input: { name: string },
  opts?: { now?: Date },
): Promise<OrganizationDetail> {
  const name = normalizeName(input.name);
  const now = opts?.now ?? new Date();

  const org = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM users WHERE id = ${user.id} FOR UPDATE
    `;
    const owner = await tx.user.findUnique({
      where: { id: user.id },
      select: { organizationLimit: true },
    });
    if (!owner) {
      throw new TeamServiceError(404, 'User not found');
    }

    const owned = await tx.organizationUser.count({
      where: { ...visibleMembershipWhere(user.id), role: 'OWNER' },
    });
    if (owned >= owner.organizationLimit) {
      throw new TeamServiceError(409, 'Organization limit reached');
    }

    const created = await tx.organization.create({
      data: { name, trialEndsAt: trialEndFrom(now) },
    });
    await tx.organizationUser.create({
      data: { organizationId: created.id, userId: user.id, role: 'OWNER' },
    });
    await stageMembershipInclusions(tx, {
      userId: user.id,
      organization: { id: created.id, externalId: created.externalId },
      catalog: MCP_POLICY_CATALOG,
      now,
    });
    await createOrgCoworkDefinition(tx, {
      organizationId: created.id,
      name: DEFAULT_COWORK_WORKSPACE_NAME,
      purpose: 'default-chats',
      createdByUserId: user.id,
      source: 'SEEDED',
      visibility: 'ORGANIZATION',
    });
    return created;
  }, SERIALIZABLE);
  invalidateModelPolicyForUser();

  return buildDetail(org.id, user.id);
}

export async function listOrganizationsForUser(
  user: {
    id: number;
  },
  options?: {
    includeSharingAccess?: boolean;
  },
): Promise<OrganizationSummary[]> {
  const memberships = await prisma.organizationUser.findMany({
    where: visibleMembershipWhere(user.id),
    include: {
      organization: {
        select: {
          externalId: true,
          name: true,
          branding: { select: { logoUrl: true } },
          _count: { select: { users: true, organizationTeams: true } },
        },
      },
    },
  });

  const summaries = memberships
    .map((membership) => ({
      id: membership.organization.externalId,
      name: membership.organization.name,
      role: membership.role,
      memberCount: membership.organization._count.users,
      subTeamCount: membership.organization._count.organizationTeams,
      logoUrl: membership.organization.branding?.logoUrl ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (options?.includeSharingAccess !== true || summaries.length === 0) {
    return summaries;
  }
  return withSharingAccess(summaries);
}

function withSharingAccess(
  summaries: OrganizationSummary[],
): OrganizationSummary[] {
  return summaries.map((summary) => ({
    ...summary,
    sharingAccess: { teamsEntitled: true },
  }));
}

export async function listOrganizationsForUserIncludingPersonal(user: {
  id: number;
}): Promise<Array<OrganizationSummary & { isPersonal: boolean }>> {
  const memberships = await prisma.organizationUser.findMany({
    where: {
      userId: user.id,
      OR: [
        { organization: VISIBLE_ORGANIZATION_WHERE },
        {
          organization: {
            personalOwnerUserId: user.id,
            deletedAt: null,
          },
          role: 'OWNER',
        },
      ],
    },
    include: {
      organization: {
        select: {
          externalId: true,
          name: true,
          personalOwnerUserId: true,
          branding: { select: { logoUrl: true } },
          _count: { select: { users: true, organizationTeams: true } },
        },
      },
    },
  });

  return memberships
    .map((membership) => ({
      id: membership.organization.externalId,
      name: membership.organization.name,
      role: membership.role,
      memberCount: membership.organization._count.users,
      subTeamCount: membership.organization._count.organizationTeams,
      logoUrl: membership.organization.branding?.logoUrl ?? null,
      isPersonal: membership.organization.personalOwnerUserId === user.id,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export async function getOrganizationDetail(
  user: { id: number },
  orgId: string,
  options?: { allowPersonal?: boolean },
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  if (!options?.allowPersonal) assertNotPersonalOrganization(membership);
  return buildDetail(membership.orgId, user.id);
}

export async function updateOrganization(
  user: { id: number },
  orgId: string,
  input: { name: string },
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to edit this organization',
    );
  }
  const name = normalizeName(input.name);
  await prisma.organization.update({
    where: { id: membership.orgId },
    data: { name },
  });
  invalidateModelPolicyForUser();
  return buildDetail(membership.orgId, user.id);
}

export async function setOrganizationLogo(
  user: { id: number },
  orgId: string,
  logoUrl: string | null,
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canEditOrg(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to edit this organization',
    );
  }

  await prisma.organizationBranding.upsert({
    where: { organizationId: membership.orgId },
    create: { organizationId: membership.orgId, logoUrl },
    update: { logoUrl },
  });

  return buildDetail(membership.orgId, user.id);
}

const DELETE_BLOCKING_SUBSCRIPTION_STATUSES: readonly BillingSubscriptionStatus[] =
  ['ACTIVE', 'PAST_DUE'];

interface OrganizationPurgeStep {
  name: string;
  run: (
    tx: Prisma.TransactionClient,
    orgInternalId: number,
  ) => Promise<unknown>;
}

const ORGANIZATION_PURGE_STEPS: readonly OrganizationPurgeStep[] = [
  {
    name: 'organizationUser',
    run: (tx, orgId) =>
      tx.organizationUser.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    name: 'sharedArtifact',
    run: (tx, orgId) =>
      tx.sharedArtifact.deleteMany({
        where: { governingOrganizationId: orgId },
      }),
  },
  {
    name: 'sharedContainerOwnerDepartureNotice',
    run: (tx, orgId) =>
      tx.sharedContainerOwnerDepartureNotice.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    name: 'organizationTeamUser',
    run: (tx, orgId) =>
      tx.organizationTeamUser.deleteMany({
        where: { organizationTeam: { organizationId: orgId } },
      }),
  },
  {
    name: 'userInvite',
    run: (tx, orgId) =>
      tx.userInvite.updateMany({
        where: { organizationId: orgId, status: 'ACTIVE' },
        data: { status: 'REVOKED' },
      }),
  },
  {
    name: 'organizationConfig',
    run: (tx, orgId) =>
      tx.organizationConfig.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    name: 'organizationBranding',
    run: (tx, orgId) =>
      tx.organizationBranding.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    name: 'digestPreference',
    run: (tx, orgId) =>
      tx.digestPreference.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    name: 'organizationGitHubConnection',
    run: (tx, orgId) =>
      tx.organizationGitHubConnection.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    name: 'providerSubscriptionAccount',
    run: (tx, orgId) =>
      tx.providerSubscriptionAccount.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    name: 'organizationPlanPriceOverride',
    run: (tx, orgId) =>
      tx.organizationPlanPriceOverride.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    name: 'billingBusinessBootstrap',
    run: (tx, orgId) =>
      tx.billingBusinessBootstrap.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    name: 'realtimeEvent',
    run: (tx, orgId) =>
      tx.realtimeEvent.deleteMany({ where: { ownerOrganizationId: orgId } }),
  },
  {
    name: 'ledgerScopeAudience',
    run: (tx, orgId) =>
      tx.ledgerScopeAudience.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    name: 'ledgerGlobalScopeAudience',
    run: (tx, orgId) =>
      tx.ledgerGlobalScopeAudience.deleteMany({
        where: { organizationId: orgId },
      }),
  },
];

export const ORGANIZATION_PURGE_STEP_NAMES: readonly string[] =
  ORGANIZATION_PURGE_STEPS.map((step) => step.name);

export async function deleteOrganization(
  user: { id: number },
  orgId: string,
): Promise<void> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (membership.role !== 'OWNER') {
    throw new TeamServiceError(
      403,
      'Only an owner can delete this organization',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM organizations WHERE id = ${membership.orgId} FOR UPDATE
    `;

    const billingAccount = await tx.billingAccount.findUnique({
      where: { organizationId: membership.orgId },
      select: { id: true },
    });

    if (billingAccount) {
      const subscriptions = await tx.billingSubscription.findMany({
        where: { billingAccountId: billingAccount.id },
        select: { status: true },
      });
      const blocking = subscriptions.some((subscription) =>
        DELETE_BLOCKING_SUBSCRIPTION_STATUSES.includes(subscription.status),
      );
      if (blocking) {
        throw new TeamServiceError(
          409,
          'This organization has a live subscription. Cancel or settle it before deleting the organization.',
        );
      }

      await tx.billingSubscription.updateMany({
        where: { billingAccountId: billingAccount.id, status: 'TRIALING' },
        data: { status: 'CANCELED', canceledAt: new Date() },
      });
    }

    for (const step of ORGANIZATION_PURGE_STEPS) {
      await step.run(tx, membership.orgId);
    }

    await tx.organization.update({
      where: { id: membership.orgId },
      data: { deletedAt: new Date(), deletedByUserId: user.id },
    });
  }, SERIALIZABLE);
  invalidateModelPolicyForUser();
}

export async function changeMemberRole(
  user: { id: number },
  orgId: string,
  memberId: string,
  input: { role: OrganizationRole },
  options: { refuseOwner?: boolean } = {},
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!isOrganizationRole(input.role)) {
    throw new TeamServiceError(400, 'Invalid role');
  }
  if (!canManageMembers(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to change roles',
    );
  }

  const refuseOwner =
    options.refuseOwner === true || membership.role === 'ADMIN';
  if (refuseOwner && input.role === 'OWNER') {
    throw new TeamServiceError(403, 'An owner role cannot be assigned here');
  }
  const target = await resolveOrgMember(membership.orgId, memberId);
  if (membership.role === 'ADMIN' && target.userId === user.id) {
    throw new TeamServiceError(403, 'You cannot change your own role');
  }
  if (refuseOwner && target.role === 'OWNER') {
    throw new TeamServiceError(403, "An owner's role cannot be changed here");
  }
  if (!canAssignRole(membership.role, target.role, input.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to change roles',
    );
  }
  if (target.role === input.role) {
    return buildDetail(membership.orgId, user.id);
  }

  if (target.role === 'OWNER' && input.role !== 'OWNER') {
    await runPrismaSerializableWrite(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM organizations WHERE id = ${membership.orgId} FOR UPDATE
      `;
      const ownerCount = await countOwners(tx, membership.orgId);
      assertNotLastOwner({ targetIsOwner: true, ownerCount });

      await tx.organizationUser.updateMany({
        where: {
          organizationId: membership.orgId,
          userId: target.userId,
          role: 'OWNER',
        },
        data: { role: input.role },
      });
      await revokeSharedArtifactGrantsOnOrganizationRoleChange(tx, {
        organizationId: membership.orgId,
        userId: target.userId,
      });
    });
    invalidateModelPolicyForUser();

    return buildDetail(membership.orgId, user.id);
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${membership.orgId} FOR UPDATE`;
    const changed = await tx.organizationUser.updateMany({
      where: {
        organizationId: membership.orgId,
        userId: target.userId,
        ...(refuseOwner ? { role: { not: 'OWNER' } } : {}),
      },
      data: { role: input.role },
    });
    if (changed.count > 0)
      await revokeSharedArtifactGrantsOnOrganizationRoleChange(tx, {
        organizationId: membership.orgId,
        userId: target.userId,
      });
    return changed;
  });
  if (refuseOwner && updated.count === 0) {
    throw new TeamServiceError(
      409,
      "This member's role changed; check it before trying again",
      { code: 'member_role_changed' },
    );
  }
  invalidateModelPolicyForUser();

  return buildDetail(membership.orgId, user.id);
}

async function archivePrivateMemberProjects(
  tx: Prisma.TransactionClient,
  organizationId: number,
  creatorUserId: number,
  auditActorUserId: number,
): Promise<void> {
  const projects = await tx.trackedWorkspace.findMany({
    where: {
      ownerOrganizationId: organizationId,
      createdByUserId: creatorUserId,
      source: 'MEMBER',
      visibility: 'PRIVATE',
      state: { not: 'DELETED' },
    },
    select: { id: true, state: true },
  });
  if (projects.length === 0) return;

  const projectIds = projects.map((project) => project.id);
  const instances = await tx.workspaceInstance.findMany({
    where: {
      trackedWorkspaceId: { in: projectIds },
      actorUserId: creatorUserId,
      state: { not: 'DETACHED' },
    },
    select: { id: true },
  });
  const instanceIds = instances.map((instance) => instance.id);
  if (instanceIds.length > 0) {
    await tx.workspaceOperation.updateMany({
      where: { instanceId: { in: instanceIds }, state: 'PENDING' },
      data: {
        state: 'CANCELLED',
        leaseExpiresAt: null,
        errorCode: 'membership-ended',
        revision: { increment: 1 },
      },
    });
    await tx.workspaceInstance.updateMany({
      where: { id: { in: instanceIds }, state: { not: 'DETACHED' } },
      data: { state: 'DETACHED', detachedAt: new Date() },
    });
  }

  const activeProjectIds = projects
    .filter((project) => project.state === 'ACTIVE')
    .map((project) => project.id);
  if (activeProjectIds.length === 0) return;
  const now = new Date();
  await tx.trackedWorkspace.updateMany({
    where: { id: { in: activeProjectIds }, state: 'ACTIVE' },
    data: {
      state: 'ARCHIVED',
      archivedAt: now,
      archiveReason: null,
      revision: { increment: 1 },
    },
  });
  await tx.workspaceAuditEvent.createMany({
    data: activeProjectIds.map((trackedWorkspaceId) => ({
      organizationId,
      trackedWorkspaceId,
      actorUserId: auditActorUserId,
      eventType: 'LIFECYCLE_ARCHIVE' as const,
      changedFields: ['state'],
      correlationId: randomUUID(),
    })),
  });
}

export type MemberRemovedHook = (
  userId: number,
  orgInternalId: number,
) => Promise<void> | void;

export interface MemberRemovalOptions {
  onMemberRemoved?: MemberRemovedHook;
}

async function notifyMemberRemoved(
  options: MemberRemovalOptions | undefined,
  userId: number,
  orgInternalId: number,
): Promise<void> {
  try {
    await options?.onMemberRemoved?.(userId, orgInternalId);
  } catch (error) {
    log.warn('Member removal follow-up failed', {
      organizationId: orgInternalId,
      error,
    });
  }
}

export async function removeMember(
  user: { id: number },
  orgId: string,
  memberId: string,
  options: MemberRemovalOptions & { refuseOwner?: boolean } = {},
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  const target = await resolveOrgMember(membership.orgId, memberId);

  if (options.refuseOwner === true && target.role === 'OWNER') {
    throw new TeamServiceError(403, 'An organization owner cannot be removed', {
      code: 'owner_target',
    });
  }

  if (!canRemoveMember(membership.role, target.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to remove this member',
    );
  }

  await runSerializableWrite(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM organizations WHERE id = ${membership.orgId} FOR UPDATE
    `;
    const affectedUserIds = Array.from(new Set([user.id, target.userId])).sort(
      (left, right) => left - right,
    );
    for (const affectedUserId of affectedUserIds) {
      await tx.$queryRaw`
        SELECT user_id FROM organization_users
        WHERE organization_id = ${membership.orgId}
          AND user_id = ${affectedUserId}
        FOR UPDATE
      `;
    }

    const currentActor = await tx.organizationUser.findFirst({
      where: { organizationId: membership.orgId, userId: user.id },
      select: { role: true },
    });
    if (currentActor === null) {
      throw new TeamServiceError(
        403,
        'You no longer have permission to remove this member',
        { code: 'actor_membership_missing' },
      );
    }

    const currentTarget = await tx.organizationUser.findFirst({
      where: { organizationId: membership.orgId, userId: target.userId },
      select: { role: true },
    });
    if (currentTarget === null) {
      throw new TeamServiceError(404, 'Member not found');
    }
    if (options.refuseOwner === true && currentTarget.role === 'OWNER') {
      throw new TeamServiceError(
        403,
        'An organization owner cannot be removed',
        { code: 'owner_target' },
      );
    }
    if (!canRemoveMember(currentActor.role, currentTarget.role)) {
      throw new TeamServiceError(
        403,
        'You do not have permission to remove this member',
      );
    }

    if (currentTarget.role === 'OWNER') {
      const ownerCount = await countOwners(tx, membership.orgId);
      assertNotLastOwner({ targetIsOwner: true, ownerCount });
    }

    await recordSharedContainerOwnerDeparture(tx, {
      organizationId: membership.orgId,
      ownerUserId: target.userId,
      reason: 'REMOVED',
    });
    await revokeSharedArtifactGrantsOnOrganizationDeparture(tx, {
      organizationId: membership.orgId,
      userId: target.userId,
    });
    await archivePrivateMemberProjects(
      tx,
      membership.orgId,
      target.userId,
      user.id,
    );

    await tx.organizationTeamUser.deleteMany({
      where: {
        userId: target.userId,
        organizationTeam: { organizationId: membership.orgId },
      },
    });
    const departure = await tx.organizationUser.deleteMany({
      where: { organizationId: membership.orgId, userId: target.userId },
    });
    if (departure.count === 0)
      throw new TeamServiceError(404, 'Member not found');
  }, 'Organization membership changed; please retry');
  invalidateModelPolicyForUser();
  await notifyMemberRemoved(options, target.userId, membership.orgId);

  return buildDetail(membership.orgId, user.id);
}

export async function leaveOrganization(
  user: { id: number },
  orgId: string,
  options?: MemberRemovalOptions,
): Promise<void> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);

  await runSerializableWrite(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM organizations WHERE id = ${membership.orgId} FOR UPDATE
    `;
    await tx.$queryRaw`
      SELECT user_id FROM organization_users
      WHERE organization_id = ${membership.orgId} AND user_id = ${user.id}
      FOR UPDATE
    `;
    const current = await tx.organizationUser.findFirst({
      where: { organizationId: membership.orgId, userId: user.id },
      select: { role: true },
    });
    if (current === null) throw new TeamServiceError(404, 'Member not found');

    if (current.role === 'OWNER') {
      const ownerCount = await countOwners(tx, membership.orgId);
      assertNotLastOwner({ targetIsOwner: true, ownerCount });
    }

    await recordSharedContainerOwnerDeparture(tx, {
      organizationId: membership.orgId,
      ownerUserId: user.id,
      reason: 'LEFT',
    });
    await revokeSharedArtifactGrantsOnOrganizationDeparture(tx, {
      organizationId: membership.orgId,
      userId: user.id,
    });
    await archivePrivateMemberProjects(tx, membership.orgId, user.id, user.id);
    await tx.organizationTeamUser.deleteMany({
      where: {
        userId: user.id,
        organizationTeam: { organizationId: membership.orgId },
      },
    });
    const departure = await tx.organizationUser.deleteMany({
      where: { organizationId: membership.orgId, userId: user.id },
    });
    if (departure.count === 0)
      throw new TeamServiceError(404, 'Member not found');
  }, 'Organization membership changed; please retry');
  invalidateModelPolicyForUser();
  await notifyMemberRemoved(options, user.id, membership.orgId);
}

export async function createSubTeam(
  user: { id: number },
  orgId: string,
  input: { name: string },
  options: {
    externalId?: string;
    onCommit?: (
      tx: Prisma.TransactionClient,
      resource: { kind: 'organization_team'; externalId: string },
    ) => Promise<void>;
  } = {},
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canManageSubTeams(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to manage sub-teams',
    );
  }
  const name = normalizeName(input.name);

  try {
    await prisma.$transaction(async (tx) => {
      const team = await tx.organizationTeam.create({
        data: {
          organizationId: membership.orgId,
          name,
          ...(options.externalId === undefined
            ? {}
            : { externalId: options.externalId }),
        },
        select: { externalId: true },
      });
      await options.onCommit?.(tx, {
        kind: 'organization_team',
        externalId: team.externalId,
      });
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new TeamServiceError(
        409,
        'A sub-team with that name already exists',
      );
    }
    throw error;
  }

  return buildDetail(membership.orgId, user.id);
}

export async function renameSubTeam(
  user: { id: number },
  orgId: string,
  teamId: string,
  input: { name: string },
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canManageSubTeams(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to manage sub-teams',
    );
  }
  const team = await resolveSubTeam(membership.orgId, teamId);
  const name = normalizeName(input.name);

  try {
    await prisma.organizationTeam.update({
      where: { id: team.id },
      data: { name },
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new TeamServiceError(
        409,
        'A sub-team with that name already exists',
      );
    }
    throw error;
  }

  return buildDetail(membership.orgId, user.id);
}

async function lockSubTeamMutationAuthority(
  tx: Prisma.TransactionClient,
  userId: number,
  orgExternalId: string,
  orgInternalId: number,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgInternalId} FOR UPDATE`;
  await tx.$queryRaw`
    SELECT user_id FROM organization_users
    WHERE organization_id = ${orgInternalId} AND user_id = ${userId} FOR SHARE
  `;
  const current = await requireMembership(userId, orgExternalId, tx);
  assertNotPersonalOrganization(current);
  if (current.orgId !== orgInternalId || !canManageSubTeams(current.role))
    throw new TeamServiceError(
      403,
      'You do not have permission to manage sub-teams',
    );
}

export async function deleteSubTeam(
  user: { id: number },
  orgId: string,
  teamId: string,
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canManageSubTeams(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to manage sub-teams',
    );
  }
  await resolveSubTeam(membership.orgId, teamId);

  await runSerializableWrite(async (tx) => {
    await lockSubTeamMutationAuthority(tx, user.id, orgId, membership.orgId);
    const team = await resolveSubTeam(membership.orgId, teamId, tx);
    await detachCascadingCustomSkillsFromCollections(
      tx,
      { ownerOrganizationTeamId: team.id },
      { ownerOrganizationTeamId: team.id },
    );
    await tx.organizationTeam.delete({ where: { id: team.id } });
  }, 'Organization teams changed; please retry');

  return buildDetail(membership.orgId, user.id);
}

export async function setSubTeamMembership(
  user: { id: number },
  orgId: string,
  teamId: string,
  memberUserIds: string[],
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!canManageSubTeams(membership.role)) {
    throw new TeamServiceError(
      403,
      'You do not have permission to manage sub-teams',
    );
  }
  await resolveSubTeam(membership.orgId, teamId);

  if (!Array.isArray(memberUserIds)) {
    throw new TeamServiceError(400, 'memberUserIds must be an array');
  }
  const uniqueIds = [...new Set(memberUserIds)];
  for (const id of uniqueIds) {
    if (typeof id !== 'string' || !isUuid(id)) {
      throw new TeamServiceError(400, 'memberUserIds must be member ids');
    }
  }

  await runSerializableWrite(async (tx) => {
    await lockSubTeamMutationAuthority(tx, user.id, orgId, membership.orgId);
    const team = await resolveSubTeam(membership.orgId, teamId, tx);
    const orgMembers = await tx.organizationUser.findMany({
      where: {
        organizationId: membership.orgId,
        user: { externalId: { in: uniqueIds } },
      },
      include: { user: { select: { id: true } } },
    });

    if (orgMembers.length !== uniqueIds.length) {
      throw new TeamServiceError(
        400,
        'All sub-team members must belong to the organization',
      );
    }

    const userIds = orgMembers.map((member) => member.user.id);

    await revokeSharedArtifactGrantsOnTeamDeparture(tx, {
      organizationId: membership.orgId,
      organizationTeamId: team.id,
      memberUserIds: userIds,
    });

    await tx.organizationTeamUser.deleteMany({
      where: { organizationTeamId: team.id },
    });
    if (userIds.length > 0) {
      await tx.organizationTeamUser.createMany({
        data: userIds.map((userId) => ({
          organizationTeamId: team.id,
          userId,
        })),
        skipDuplicates: true,
      });
    }
  }, 'Another change to this group was saved at the same time. Please try again.');

  return buildDetail(membership.orgId, user.id);
}
