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
  orgBotModePolicyFromConfig,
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
// NOTE: `@/lib/billing/entitlements` imports back from this module
// (`listOrganizationsForUser`). The cycle is function-level only — neither
// module reads the other at module-init time — so it resolves fine under both
// webpack and CJS/Jest.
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

/** Default usage-stats threshold when no `OrganizationConfig` row exists. */
const DEFAULT_USAGE_STATS_MIN_ROLE: OrganizationRole = 'ADMIN';

/**
 * Nothing configured when no `OrganizationConfig` row exists. Every scope is
 * `null` (unset ⇒ member's choice), NOT `false` (which now means prohibited).
 */
const DEFAULT_ENFORCED_SYNC: EnforcedSyncScopes = {
  transcripts: null,
  plans: null,
  metadata: null,
  summaries: null,
};

// The scope → capability mapping and its coverage projection live in `./types`
// so the browser bundle can reuse them; re-exported here because this module is
// the server-side entry point every caller already imports from.
export {
  canForceEnableUncoveredScopes,
  ENFORCE_SHARING_CAPABILITY_BY_SCOPE,
  FULL_ENFORCEMENT_COVERAGE,
  enforcementCoverageFromCapabilities,
  isScopeRequired,
  type EnforcedSyncScopeKey,
  type EnforcementScopeCoverage,
} from './types';

/** Human label per scope, for plan-gate error messages. */
const SCOPE_LABEL: Readonly<Record<EnforcedSyncScopeKey, string>> = {
  metadata: 'usage metadata',
  plans: 'plans',
  summaries: 'session summaries',
  transcripts: 'transcripts',
};

/**
 * Resolve which data-sharing scopes the org's current plan covers.
 *
 * Coverage decides two different things at projection time (see
 * {@link buildOrgEnforcedSettings}): a scope the plan covers reads its stored
 * column literally, while one it does not is force-enabled — but only for an
 * org that still holds SOME enforcement capability. A fully lapsed org
 * (`source: 'none'`, `capabilities: []`) therefore enforces only its stored
 * PROHIBITIONS, so a ZDR customer whose card expires neither starts shipping
 * transcripts again nor has the whole catalogue forced on.
 */
export async function resolveEnforcementCoverageForOrg(
  orgExternalId: string,
): Promise<EnforcementScopeCoverage> {
  const entitlements = await resolveOrgEntitlements(orgExternalId);
  return enforcementCoverageFromCapabilities(entitlements.capabilities);
}

// The CAN-2311 org teams gate (`requireOrgTeamsCapability`) was removed with
// the subscription tier system: every organization holds team features.

/**
 * Resolve plan coverage for a whole SET of orgs at once, for callers that would
 * otherwise await {@link resolveEnforcementCoverageForOrg} inside a loop.
 *
 * `resolveOrgEntitlements` reads the org, its billing account, every
 * subscription, and the per-plan rows, and none of that is cached across calls.
 * Sequential awaits in a per-membership or per-invite loop therefore multiply a
 * heavy query by the row count on paths as hot as the desktop enforced-settings
 * probe (every client, at startup and every 20 minutes).
 *
 * The de-duplication is a per-call memo only: coverage must follow a
 * subscription change on the very next request, so nothing here outlives the
 * call.
 */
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

/**
 * Resolve the org's usage-stats min role, treating a missing config row as the
 * `ADMIN` default. Keyed on the internal org id resolved by `requireMembership`.
 */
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

/** The org's stored outside-agent and data-sharing enforcement state. */
export interface OrgEnforcedConfigState {
  externalAgentAccess: OrganizationExternalAgentAccessWire;
  allowExternalContainerSharing: boolean;
  /** Live share outside the organization (CAN-10166); on by default. */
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
  /**
   * Present only when set, so it joins the gateway revision only then and
   * revisions issued before it existed stay valid.
   */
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
  /** Bot modes (CAN-10152), validated at read time; `null` is not set. */
  botDefaultMode: BotMode | null;
  botMaxMode: BotMode | null;
}

/**
 * Resolve the org's stored outside-agent and data-sharing configuration,
 * treating a missing config row as nothing configured. Keyed on its internal id.
 *
 * Deliberately unfiltered by the org's billing plan: this read backs the admin
 * settings surface, which must keep showing an uncovered scope's stored value
 * (rendered read-only with an upgrade affordance). Plan coverage is applied at
 * projection time in {@link buildOrgEnforcedSettings}, never here, so a
 * downgrade followed by an upgrade restores the configuration intact.
 */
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
      botDefaultMode: null,
      botMaxMode: null,
    };
  }
  const botModes = orgBotModePolicyFromConfig(config);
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
    botDefaultMode: botModes.defaultMode,
    botMaxMode: botModes.maxMode,
  };
}

/**
 * Resolve just the org's stored per-scope configuration. Thin wrapper over
 * {@link resolveOrgEnforcedConfig}.
 */
export async function resolveEnforcedSyncForOrg(
  orgInternalId: number,
): Promise<EnforcedSyncScopes> {
  const state = await resolveOrgEnforcedConfig(orgInternalId);
  return state.enforcedSync;
}

/**
 * Resolve the org's appearance/branding, treating a missing branding row as
 * all-null defaults. Keyed on the internal org id. The extensible appearance
 * read: future `themeName` / `colorMode` / `theme` fields resolve here too.
 */
export async function resolveBrandingForOrg(
  orgInternalId: number,
): Promise<OrganizationBrandingDetail> {
  const branding = await prisma.organizationBranding.findUnique({
    where: { organizationId: orgInternalId },
    select: { logoUrl: true },
  });
  return { logoUrl: branding?.logoUrl ?? null };
}

/** A stored kind, only beside a URL and only one this server knows. */
function storedGatewayKindField(config: {
  readonly modelGatewayBaseUrl: string | null;
  readonly modelGatewayKind?: string | null;
}): { modelGatewayKind?: AiGatewayKind } {
  const kind = config.modelGatewayBaseUrl
    ? parseAiGatewayKind(config.modelGatewayKind)
    : null;
  return kind ? { modelGatewayKind: kind } : {};
}

/** The subset of `OrganizationConfig` columns that drive enforced policies. */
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
  // Optional so callers that predate the usage-data policy still type-check;
  // absent reads as "not prohibited".
  prohibitMemberProductAnalytics?: boolean;
  prohibitMemberErrorReports?: boolean;
  prohibitMemberSessionReplay?: boolean;
  prohibitMemberActiveUseSignal?: boolean;
  prohibitMemberFeatureFlagIdentity?: boolean;
  /** The config row's ID: keys a default gateway no row stores yet. */
  externalId?: string;
  /**
   * Every gateway, the default first (CAN-10011). Absent: the legacy columns
   * alone describe the one gateway.
   */
  aiGateways?: readonly AiGatewayRow[];
}

/** Prisma `select` for every column {@link buildOrgEnforcedSettings} reads. */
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

/**
 * The organization's `model-gateway` policies: each gateway switched on, the
 * default first, while Offer to members is on. Without stored rows the legacy
 * columns describe the one gateway, as before gateway lists.
 */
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

/**
 * Map an org's typed config columns into the generic enforced-settings entry.
 * This columns → `TelemetrySyncEnforcedPolicy` mapping is the single
 * server-side place a new policy kind plugs in, and the only place plan
 * coverage is applied.
 *
 * Three-state reading, strictly: `=== true` ⇒ required, `=== false` ⇒
 * prohibited, `null` ⇒ neither map. A `!== true` test anywhere here would
 * silently prohibit every unset scope.
 *
 * - `enforceMemberDataSharing === false` — the master switch is off, so NOTHING
 *   is enforced and every scope column is inert. This is the contract stated by
 *   the schema comment ("no scope is enforced and every scope column below is
 *   inert"), by `EnforcedSyncScopes` in `./types` ("the effective state for
 *   every scope while `enforceMemberDataSharing` is false"), and by the admin
 *   card's own confirm copy ("Turning it off only hands the choice back").
 *
 *   Emitting requirements here — as an earlier revision did — broke that
 *   promise in the one direction the admin cannot recover from: an admin who
 *   switches enforcement off to hand the choice back keeps every member pinned
 *   and locked, while the card hides the scope list precisely because
 *   enforcement is off, so the stored requirement is invisible AND unclearable
 *   from the UI. The migration backfills the master switch to `true` for every
 *   org that was already requiring a scope, so no existing enforcement is
 *   dropped by honoring this.
 * - `enforceMemberDataSharing === true` — the configuration is exhaustive, so
 *   ALWAYS emit a policy (all-scopes-off is now full prohibition, not "nothing
 *   enforced") with `prohibitedScopes` alongside `scopes`.
 *
 * What the per-scope capability BUYS is the ability to turn a scope off. An
 * enforcing org whose plan does not cover a scope therefore gets that scope
 * force-enabled — required at `organization` visibility for every member —
 * rather than left to each member. That is the paywall: an org that wants
 * usage metadata to stop leaving its members' machines buys Enterprise, and an
 * org that wants transcripts/plans/summaries to stop buys Business.
 *
 * Three boundaries on that, all load-bearing:
 *
 * - Force-enablement applies only to an org that holds SOME enforcement
 *   capability (`canForceEnableUncoveredScopes`). The master switch is
 *   role-gated, not capability-gated, so without this a $0 org could pin all
 *   four scopes on for every member. See that function for the full reasoning.
 *
 * - A PROHIBITION always wins, covered or not. An org that blocked a scope
 *   while entitled keeps that block after a downgrade — rolling it back would
 *   resume uploading data the org explicitly said not to upload, which is not
 *   something a lapsed subscription may do. So an uncovered scope is
 *   force-enabled only when its column is not `false`.
 * - The MASTER SWITCH still gates everything. Force-enablement is part of the
 *   org's policy, so an org with `enforceMemberDataSharing === false` enforces
 *   nothing at all and every member keeps their own choice. Forcing a scope on
 *   for an org that has not opted into governing its members would reach past
 *   the policy this card describes.
 *
 * The stored columns are never mutated by a plan change, so re-upgrading
 * restores the admin's configuration intact.
 */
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
  // Model policy is projected off the stored master switch ALONE — no coverage
  // gate, unlike the telemetry scopes above. A model policy is a compliance
  // boundary (which models may see this org's prompts), so an entitlement lapse
  // mid-cycle must not silently start allowing models the org declared
  // off-limits. The escape hatch lives on the write side instead: a non-entitled
  // org may always RELAX or fully disable the policy — see
  // {@link modelPolicyTightens}.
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
    // One policy per gateway offered to members, the default first; older
    // desktops take the first (CAN-10011).
    for (const gateway of organizationGatewayPolicies(columns)) {
      policies.push(gateway);
    }
  }
  // Member usage data: no plan coverage and no master switch. Prohibitions
  // only narrow, so the policy is emitted only when one flow is turned off.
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

/**
 * Resolve the generic org-enforced policies for a user across every org they
 * belong to. Orgs (and policies) that enforce nothing are dropped, so an empty
 * array means "no enforcement".
 */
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

  // Only orgs that actually configured something pay for a plan lookup: an
  // unconfigured org projects to `null` under any coverage. The ones that do are
  // resolved in ONE concurrent, de-duplicated batch rather than sequentially
  // inside the loop below — see {@link resolveEnforcementCoverageForOrgs}.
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

/** Resolve the policies attached to one organization for background work. */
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

/**
 * True when the org has any scope opinion or the master switch on. Selects
 * which orgs need a plan-coverage lookup; the usage-data prohibitions are
 * projected without coverage, so they deliberately don't count here.
 */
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

/**
 * Scopes an organization prohibits for work it owns. The ingest and plan
 * services call this only after resolving the governing organization.
 *
 * Prohibitions are deliberately NOT filtered by the org's billing plan: a
 * lapsed subscription must not silently resume uploads the org blocked.
 */
export interface ProhibitedTelemetryScopes {
  transcripts: boolean;
  plans: boolean;
  metadata: boolean;
  summaries: boolean;
}

/** Nothing prohibited — the shape returned for an organization not enforcing. */
export const NO_PROHIBITED_TELEMETRY_SCOPES: ProhibitedTelemetryScopes = {
  transcripts: false,
  plans: false,
  metadata: false,
  summaries: false,
};

/** One lean query for the ingest path, keyed by the governing organization. */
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

/**
 * Authorize that `userId` belongs to the org identified by `orgExternalId` and
 * return its internal id plus the viewer's role. Non-members and unknown orgs
 * are indistinguishable (both 404) so membership is not leaked.
 */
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

/**
 * Resolve the timestamp at which `memberExternalId` joined the org identified by
 * `orgExternalId` (their `OrganizationUser.createdAt`). Callers must have already
 * authorized the viewer (e.g. via `requireMembership` or `getOrganizationDetail`).
 * Throws a 404 `TeamServiceError` when the subject is not a member of the org, so
 * non-membership is not leaked.
 */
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

/**
 * Resolve the internal user ids of every member of a sub-team. Used to build
 * the "team scope = the activity of that team's members" telemetry/feed
 * predicate. An empty result must map to a predicate that matches zero rows.
 */
export async function resolveTeamMemberUserIds(
  teamInternalId: number,
): Promise<number[]> {
  const rows = await prisma.organizationTeamUser.findMany({
    where: { organizationTeamId: teamInternalId },
    select: { userId: true },
  });
  return rows.map((row) => row.userId);
}

/**
 * Owner-count reader scoped to a transaction client. The last-owner invariant
 * is only race-free when this count and the mutation that depends on it run in
 * the same Serializable transaction, so callers must pass their `tx` client
 * rather than the top-level `prisma` instance.
 */
function countOwners(
  tx: Prisma.TransactionClient,
  orgInternalId: number,
): Promise<number> {
  return tx.organizationUser.count({
    where: { organizationId: orgInternalId, role: 'OWNER' },
  });
}

/**
 * Run `write` under SERIALIZABLE, absorbing bounded serialization conflicts.
 *
 * The callback is re-invoked from scratch on every attempt, so anything it
 * reads — including the current membership set and the entitlement state the
 * capability gate gets — is re-read on the retry rather than carried over from
 * the aborted attempt. That is what keeps the retry from reintroducing the
 * stale-read the isolation level exists to prevent.
 */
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

/** Reconstruct the full org detail payload from the persisted rows. */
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

  // Map each user's internal id to the externalIds of the sub-teams they are in.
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
      // Org-scoped override precedence, applied uniformly to every row
      // (including the viewer's own): a non-null override wins; null falls back
      // to the member's real global value. The override never leaks outside this
      // org because it is stored per (org, user) on the membership row.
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

/**
 * Compare one semantic Terra decision for entitlement checks. Settings keep
 * both stored aliases on the wire so an older writer can preserve them.
 */
function modelPolicySettingsIds(ids: readonly string[]): string[] {
  return [
    ...new Set(
      ids.map((id) => (id === 'gpt-6.1-terra' ? 'openai/gpt-6.1-terra' : id)),
    ),
  ];
}

/** Match the database trigger before echoing an old or new settings save. */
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

/** Read the org config, including outside-agent access. Any member may read it. */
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

/** The three stored columns that make up an org's model policy. */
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

/**
 * True when this write TIGHTENS the org's model policy — the only direction the
 * `enforce_model_policy` capability gates.
 *
 * The capability gate cannot be a plain "changed?" test, because
 * {@link buildOrgEnforcedSettings} projects a model policy purely off
 * `enforceMemberModelPolicy === true`, with no coverage gate — deliberately, so
 * an entitlement lapse mid-cycle never silently stops refusing models the org
 * declared off-limits (this is a compliance boundary, not a cost control). But
 * enforcement that survives a downgrade AND a gate that rejects every change
 * together freeze an org at its last reviewed snapshot forever: with
 * `reviewedModelIds` as the allowlist, every newly shipped model is blocked
 * from then on and no admin action can undo it.
 *
 * Relaxations are therefore exempt from THIS check. The exemption below covers
 * an org that does not hold {@link MODEL_POLICY_CAPABILITY}: it may turn the master switch off, un-block
 * an id, or review additional ids — it simply may not point the policy at
 * anything MORE than it already covers:
 *
 * - master switch ending OFF ⇒ nothing is projected, so the write cannot
 *   tighten regardless of what the (now inert) id columns say;
 * - master switch turning ON ⇒ tightening;
 * - a newly blocked id ⇒ tightening;
 * - a dropped reviewed id ⇒ tightening, since "absent from the reviewed
 *   snapshot" is itself a block.
 */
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

/** A provided Bot mode that is not a known id; never echoes the input. */
const UNKNOWN_BOT_MODE = 'Choose one of the Bot modes.';

/**
 * The Bot mode fields of a config write, each a known id, `null` (clear) or
 * absent (unchanged). Anything else is a 400 that names no input.
 */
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

/**
 * Update the org config. Owners + admins edit ordinary settings; outside-agent
 * access is owner-only. Upserts the 1:1 config row.
 *
 * `usageStatsMinRole`, `enforceMemberDataSharing`, and `enforcedSync` are all
 * optional and independent: a caller may update any one without sending (and
 * possibly clobbering) the others. Any field left `undefined` is preserved
 * as-is, and the persisted value is reflected back in the returned detail.
 *
 * Two data-sharing rules layer on top of that:
 *
 * - **Tier gate (§10).** A write that CHANGES a scope the org's plan does not
 *   cover is rejected with a 403. This is server-authoritative because a
 *   UI-only gate is trivially bypassed by calling the PATCH route directly.
 * - **Materializing unset (§1).** The master switch means "this configuration
 *   is exhaustive", so a save that CARRIES an `enforcedSync` payload while
 *   enforcement is (or becomes) enabled materializes every `null` scope to
 *   `false` (prohibited) — but ONLY for scopes the plan covers. Materializing
 *   an uncovered scope would make a Business org prohibit its own metadata on
 *   first save, which is exactly the bug the nullable columns exist to prevent.
 *
 *   A switch-only PATCH deliberately does NOT materialize. The migration turned
 *   `enforceMemberDataSharing` on for every org that was merely REQUIRING a
 *   scope under the old model, so those admins never opted into an exhaustive
 *   configuration; materializing on their next unrelated save would convert
 *   "member's choice" into "blocked everywhere, including on the member's own
 *   private account" without anyone asking for it.
 *
 *   Carrying a scope map is necessary but NOT sufficient: `prohibitionAware`
 *   must also be true. Materializing is itself the act of writing prohibitions,
 *   so it may only run for a caller that understands what `false` now means.
 *   Without this second gate the route's `false` -> `null` downgrade is undone
 *   one function later — a stale admin tab (or the mobile app, whose toggles
 *   are binary and whose "off" means "member's choice") sends a full scope map
 *   with no marker, every `false` and every omitted key lands as `null`, and
 *   materialization then rewrites those `null`s to `false`, prohibiting scopes
 *   org-wide off a single unrelated save. That is precisely the outcome the
 *   marker exists to prevent, so both halves have to honor it.
 *
 *   The gate is SYMMETRIC, and it has to be. A non-prohibition-aware body may
 *   neither create a prohibition nor destroy one: since `enforcedSync` is a
 *   full replacement and such a client's `false` arrives as `null`, gating only
 *   the create direction would let the same stale tab or mobile toggle silently
 *   ERASE every stored prohibition instead — members' desktops would resume
 *   uploading a blocked scope with nothing surfaced. A stored `false` is
 *   therefore preserved through any write that could not have meant to lift it.
 */
export async function updateOrganizationConfig(
  user: { id: number },
  orgId: string,
  input: {
    usageStatsMinRole?: OrganizationRole;
    externalAgentAccess?: OrganizationExternalAgentAccessWire;
    allowExternalContainerSharing?: boolean;
    /**
     * Live share outside the organization (CAN-10166). Turning it off
     * revokes outside grants and every pending invite on the organization's
     * live shares in the same transaction.
     */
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
    /**
     * Bot modes (CAN-10152): a `BotMode` id sets it, `null` clears it. Any
     * other string is refused here, after the role gate.
     */
    botDefaultMode?: string | null;
    botMaxMode?: string | null;
    /**
     * True when the request body proved it came from a prohibition-aware
     * client (see `parseEnforcedSync`). Defaults to false so any caller that
     * has not opted in is treated as legacy — fail closed, not open.
     */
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
  // Set when this write turns outside live sharing off: swept once more
  // after commit, with a fresh snapshot, for grants an add or claim
  // committed while this transaction waited on the organization row.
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
    // Member usage data: narrowing only, so no plan-coverage check like data
    // sharing, but role-gated like every other config write.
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
    // Public artifact links: the same Owner/Admin gate. Turning it off writes
    // no artifact; links pause because access is computed at read time.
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
    // Checked only when the save touches a Bot mode, against the row this
    // transaction read, so an unrelated policies save never fails on it.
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

    // Field shapes only. Whether an active default has a URL and models is
    // the list's rule (`validateLegacyMirror` below, when gateway fields
    // change): Offer to members alone doesn't make a switched-off default
    // active, so it must not refuse an unrelated policies save (CAN-10011).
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
    // The flat gateway fields edit the default gateway only (CAN-10011):
    // clearing its URL removes it and the next switched-on gateway becomes
    // the default. A clear that leaves other gateways keeps the owner-level
    // switches, which an older client clears only because it knows of one.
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
            // Turning Offer on from an older editor switches the default on
            // too; resending Offer that is already on never undoes a
            // switch-off made in the list. Offer turning on already needs the
            // entitlement (`modelGatewayRequiresCapability`).
            enabled:
              input.enforceMemberModelGateway === true &&
              !current.enforceMemberModelGateway
                ? true
                : undefined,
          },
        )
      : [];
    // Offer to members asked on with no gateway left to offer: the mirror
    // would store it off. Refuse with the configuration's own 400 before the
    // plan check, whose 403 would misname the problem for an organization
    // without the plan (CAN-10011 review, fixed in CAN-10012).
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
    // What this write stores and returns for the gateway fields.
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
          // A body that cannot EXPRESS a prohibition is not asking to LIFT one.
          // `enforcedSync` is a full replacement, and the route downgrades a
          // non-prohibition-aware client's `false` to `null` (an omitted key reads
          // as `null` too). Without this, gating materialization on the marker
          // would swap one silent corruption for its mirror image: instead of a
          // stale tab or a mobile toggle CREATING prohibitions org-wide, it would
          // ERASE every stored one -- members' desktops would quietly resume
          // uploading a scope the admin had blocked, with nothing logged.
          //
          // Running before the coverage check below also keeps a prohibition the
          // plan no longer covers from reading as a change and throwing a
          // spurious 403 at an admin who never touched that scope.
          if (
            enforcedSync !== undefined &&
            input.prohibitionAware !== true &&
            nextScopes[key] === null &&
            current.enforcedSync[key] === false
          ) {
            nextScopes[key] = false;
          }
          if (coverage[key]) {
            // Covered: an unset scope materializes to prohibited once the org's
            // configuration is declared exhaustive — and only when this PATCH
            // actually carries that configuration, from a client that knows
            // `false` means "prohibited". A legacy or binary-toggle client cannot
            // declare an exhaustive configuration, so its `null`s stay `null`.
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
    // Only the provided fields: a value read through validation (a garbled
    // maximum reads as the lowest mode) is never written back unasked.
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
    // D21: outside live sharing turned off ends it now, in this transaction.
    if (current.allowExternalLiveSharing && !nextAllowExternalLiveSharing) {
      await revokeOutsideLiveShares(membership.orgId, tx);
      liveShareSweepOrganizationId = membership.orgId;
    }
    // Removing a gateway removes every member's cloud chats key for it, so a
    // stale key cannot return if the same URL is added again. A URL change
    // keeps the rows; they read as `stale_url` until each member saves again.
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

    // Reflect the persisted value back for any field the caller did not set;
    // `current` was read above, so the untouched enforcement fields are already
    // the persisted ones.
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
        // Undefined drops out of the revision, as an absent kind does.
        modelGatewayKind: savedGateway.modelGatewayKind ?? undefined,
      }),
    };
  });
  if (liveShareSweepOrganizationId !== null) {
    await sweepOutsideLiveShares(liveShareSweepOrganizationId);
  }
  return detail;
}

/**
 * Drop the telemetry ingest path's memoized prohibition set for an org whose
 * policy just changed.
 *
 * Without this the memo is a hard TTL, so a prohibition an admin just saved
 * keeps ALLOWING uploads for the rest of that window. Closing it on write makes
 * the stale-ALLOW gap the request round trip instead.
 *
 * `telemetry-service` imports back from this module
 * (`resolveProhibitedTelemetryScopesForOrganization`), so the import is
 * function-level —
 * the same cycle-breaking shape used for `@/lib/billing/entitlements` at the top
 * of this file, deferred here so every consumer of `team-service` does not load
 * the ingest module graph for a rare admin-write path.
 */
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
  // Every org starts its own 30-day self-trial at creation (Option B: open
  // creation, no capability gate, no credit mint). Stamp is unconditional —
  // writing the column is harmless while `canopy-billing-enabled` is off, and
  // keeps trial state consistent the moment the flag flips.
  const now = opts?.now ?? new Date();

  const org = await prisma.$transaction(async (tx) => {
    // Lock the owner row so concurrent creates serialize and cannot both pass
    // the quota check. Matches the SELECT ... FOR UPDATE + SERIALIZABLE idiom
    // used by the other owner-count guards in this file, without mutating the
    // row (no spurious users.updated_at write).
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
    /**
     * Attach advisory `sharingAccess` per organization for share dialogs.
     * Off by default so dashboards don't pay the entitlement reads.
     */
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

/**
 * Attach each organization's advisory share access. Every organization holds
 * team features, so the answer is constant.
 */
function withSharingAccess(
  summaries: OrganizationSummary[],
): OrganizationSummary[] {
  return summaries.map((summary) => ({
    ...summary,
    // compat: shipped desktops gate sharing on this optional field.
    sharingAccess: { teamsEntitled: true },
  }));
}

/**
 * MCP's account-bound organization discovery includes the current user's
 * Personal organization. Keep the browser-facing list above unchanged: its
 * visibleMembershipWhere intentionally excludes Personal.
 */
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

/**
 * Set (or clear, with `null`) the org logo URL. Owners + admins only; upserts
 * the 1:1 branding row (the appearance home). Returns the full org detail, per
 * the org-mutation convention. Setting a new logo goes through the moderated
 * upload/commit flow, which passes the published GCS URL here.
 */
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

/**
 * Subscription states that block deletion. A live subscription still bills, and
 * there is nothing sane to do with the money once the org is gone, so the owner
 * must cancel or settle first.
 */
const DELETE_BLOCKING_SUBSCRIPTION_STATUSES: readonly BillingSubscriptionStatus[] =
  ['ACTIVE', 'PAST_DUE'];

/**
 * One purge statement in the org tombstone. Named and listed rather than
 * inlined so the retain/purge line is reviewable in one place and each step is
 * individually assertable in tests (precedent: `src/lib/memory/store.ts`).
 */
interface OrganizationPurgeStep {
  name: string;
  run: (
    tx: Prisma.TransactionClient,
    orgInternalId: number,
  ) => Promise<unknown>;
}

/**
 * Everything a tombstone severs. ACCESS EDGES AND ORG SETTINGS ONLY — the
 * `organizations` row and its `organization_teams` survive as inert anchors, so
 * all billing/financial rows, `ai_credit_expiry_cursor`, all telemetry, all
 * org-owned content (pipelines, skills, agents, collections, shared plans and
 * runs) and all memory rows are deliberately RETAINED.
 *
 * Adding a relation to `Organization` means making a conscious retain/purge
 * decision here; `organization-tombstone-contract.test.ts` fails until you do.
 *
 * Ordering: memberships first. `OrganizationUser` is the chokepoint every
 * user-facing surface resolves through, so dropping it is what actually takes
 * the org dark. Every step here runs in ONE transaction, so ordering has no
 * effect on failure behaviour — a later failure rolls the membership delete
 * back with everything else. The ordering is documentary: it puts the kill
 * switch first so the sequence reads in order of consequence, and so a future
 * edit that splits this list across transactions inherits the safe order.
 */
const ORGANIZATION_PURGE_STEPS: readonly OrganizationPurgeStep[] = [
  {
    // The kill switch: `user.organizationIds` and every org list query derive
    // from these rows, and `requireMembership` 404s once they are gone.
    name: 'organizationUser',
    run: (tx, orgId) =>
      tx.organizationUser.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    // Shared artifacts the organization governs, its teams' included
    // (CAN-8016). Tombstoned organizations read as not_found already; this
    // deletes them, and the revision and upload delete triggers queue their
    // objects. One transaction, so its place after the kill switch is
    // documentary.
    name: 'sharedArtifact',
    run: (tx, orgId) =>
      tx.sharedArtifact.deleteMany({
        where: { governingOrganizationId: orgId },
      }),
  },
  {
    // Organizations are soft deleted; the organization FK alone cannot purge these.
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
    // Explicit REVOKE rather than relying on the `SetNull` FK: an invite left
    // ACTIVE with a null org is a redeemable invite into nothing.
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
    // Digest settings are mutable org configuration. Generated digest history
    // remains as an inert audit record after memberships are removed.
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
    // Must go, or `findOrCreateBusinessOrg` pins a future business re-subscribe
    // to this tombstone forever.
    name: 'billingBusinessBootstrap',
    run: (tx, orgId) =>
      tx.billingBusinessBootstrap.deleteMany({
        where: { organizationId: orgId },
      }),
  },
  {
    // Ephemeral transport with no FK, so nothing else would ever clean it up.
    name: 'realtimeEvent',
    run: (tx, orgId) =>
      tx.realtimeEvent.deleteMany({ where: { ownerOrganizationId: orgId } }),
  },
  {
    // Which organization can read a mirrored Agent Ledger scope. Every read
    // rechecks membership, so access already ended above; the lease row is an
    // access edge and goes too. The entries stay with the accounts that wrote
    // them, as their private summaries do.
    name: 'ledgerScopeAudience',
    run: (tx, orgId) =>
      tx.ledgerScopeAudience.deleteMany({ where: { organizationId: orgId } }),
  },
  {
    // The same access edge for global (workflow) Ledger scopes the
    // organization owns (CAN-4545). The scopes keep their pinned owner and
    // stay with the accounts that wrote them; they never become Personal.
    name: 'ledgerGlobalScopeAudience',
    run: (tx, orgId) =>
      tx.ledgerGlobalScopeAudience.deleteMany({
        where: { organizationId: orgId },
      }),
  },
];

/** Exposed for the tombstone contract test; not part of the service API. */
export const ORGANIZATION_PURGE_STEP_NAMES: readonly string[] =
  ORGANIZATION_PURGE_STEPS.map((step) => step.name);

/**
 * Tombstone an organization. The org disappears from every user-facing surface
 * but its row and all financial/telemetry history survive — see
 * `ORGANIZATION_PURGE_STEPS` for the retain/purge line and the `Organization`
 * model comment for why a hard delete is not possible (two `onDelete: Restrict`
 * FKs deliberately preserve financial history).
 *
 * Throws 409 when a live subscription would keep billing a card for an org that
 * no longer exists. A TRIALING subscription is flipped to CANCELED in the same
 * transaction: renewal is self-driven (the sweep selects on live statuses and
 * converts trials into charges), so skipping the flip bills the card later.
 */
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
    // Serialize against concurrent membership/role writes on this org, matching
    // the last-owner guard idiom above.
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
  /**
   * `refuseOwner` (MCP): never assign OWNER and never change an owner, even
   * one promoted after the target was read; the update is predicated on it.
   * Admin actors always enforce this restriction, regardless of the option.
   */
  options: { refuseOwner?: boolean } = {},
): Promise<OrganizationDetail> {
  const membership = await requireMembership(user.id, orgId);
  assertNotPersonalOrganization(membership);
  if (!isOrganizationRole(input.role)) {
    throw new TeamServiceError(400, 'Invalid role');
  }
  // Refuse Members before resolving a target in the selected organization.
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
    // Retried on a serialization abort: the grant revocation widens what
    // this transaction reads (CAN-8220), and every step is safe to replay.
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

  // Organization first, like every membership writer: the membership trigger
  // takes it anyway, but only after locking this row.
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
    // CAN-8220: an Owner or Admin who no longer manages the organization
    // loses the grants on its artifacts they can no longer edit.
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

/** Runs once a member's removal from an organization has committed. */
export type MemberRemovedHook = (
  userId: number,
  orgInternalId: number,
) => Promise<void> | void;

export interface MemberRemovalOptions {
  /**
   * The routes pass the former-member cloud project archive (REG-3091). It is
   * injected, not imported: the standalone workers bundle this module, and the
   * cloud services it needs reach `server-only` (docker/worker-bundles.test.mjs).
   */
  onMemberRemoved?: MemberRemovedHook;
}

/** A failing hook never fails the removal, which has already committed. */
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
    // Non-owner role changes do not take the organization lock. Lock both
    // affected membership rows after the organization, in ascending user-id
    // order, before re-reading either role or starting destructive cleanup.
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

    // Keep the invariant explicit if removal permissions ever allow owners.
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

    // Removing org membership must also drop any sub-team memberships in this
    // org, otherwise orphaned OrganizationTeamUser rows survive.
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
    // Recheck on every attempt: an ownership transfer can commit before a
    // retry, and ordinary role edits need not hold the organization lock.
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
  /**
   * MCP keyed creates: a caller-chosen team ID, and `onCommit`, run in the
   * creating transaction, so a receipt settles with the team or not at all.
   */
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

/** Team membership and team deletion revoke project grants. Serialize both with
 * the work-organization authority fence before touching teams or descendants.
 * The organization row comes first, as for grant writers and every membership
 * writer (see the global order beside `claimCloudMemoryExposure`), so this
 * wait on the actor's membership row has no reverse edge. */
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

  // Deleting the team cascades to its `custom_skills`, which trips the
  // `SkillCollectionCustomSkill` RESTRICT whenever one of those skills sits in
  // any collection — including a collection owned by someone else. Clear the
  // join rows (and fix the foreign collections' denormalized counts) first, in
  // the same transaction as the delete.
  //
  // SERIALIZABLE because detach-then-delete is only correct if nothing re-links
  // a skill in between: at READ COMMITTED a concurrent "add skill to
  // collection" lands in that window and reintroduces the very P2003 this is
  // clearing (CAN-2220).
  //
  // The organization lock orders this against grant writers, so the two never
  // deadlock. One that waited still started its snapshot before the other
  // committed, so its cascade can hit a SERIALIZABLE conflict on a grant row
  // the other removed; the bounded retry reruns it from scratch.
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
    // Enforce the subset-of-org-membership invariant: every id must resolve to a
    // current member of this org.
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
