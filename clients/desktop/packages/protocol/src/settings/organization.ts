import { z } from 'zod';
import type { BillingCapability } from '../billing';
import type {
  CanopyOrgEnforcedSettings,
  ModelGatewayModel,
} from '../canopy-server';
import type { AiGatewayKind } from '../model-gateway/presets';
import { settingsDtoSchema } from './operation-definition';

export type OrganizationRole = 'OWNER' | 'ADMIN' | 'MEMBER';

export const ORGANIZATION_ROLES: readonly OrganizationRole[] = [
  'OWNER',
  'ADMIN',
  'MEMBER',
];

export function isOrganizationRole(value: unknown): value is OrganizationRole {
  return value === 'OWNER' || value === 'ADMIN' || value === 'MEMBER';
}

export type OrgTeamsLapseReason =
  | 'trial_ended'
  | 'payment_failed'
  | 'subscription_ended';

export interface OrgTeamsLapsedError {
  error: string;
  code: 'org_teams_lapsed';
  lapseReason: OrgTeamsLapseReason | null;
  requiredPlanName: string | null;
  trialEndedAt: string | null;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  role: OrganizationRole;
  memberCount: number;
  subTeamCount: number;
  logoUrl: string | null;
  sharingAccess?: { teamsEntitled: boolean };
}

export interface OrganizationMember {
  id: string;
  name: string;
  email: string;
  image: string | null;
  role: OrganizationRole;
  subTeamIds: string[];
}

export interface OrganizationSubTeam {
  id: string;
  name: string;
  memberCount: number;
}

export interface EnforcedSyncScopes {
  transcripts: boolean | null;
  plans: boolean | null;
  metadata: boolean | null;
  summaries: boolean | null;
}

export const ENFORCED_SYNC_SCOPE_KEYS: readonly (keyof EnforcedSyncScopes)[] = [
  'metadata',
  'plans',
  'summaries',
  'transcripts',
];

export type EnforcedSyncScopeKey = keyof EnforcedSyncScopes;

export const ENFORCE_SHARING_CAPABILITY_BY_SCOPE: Readonly<
  Record<EnforcedSyncScopeKey, BillingCapability>
> = {
  metadata: 'enforce_sharing_metadata',
  plans: 'enforce_sharing_plans',
  summaries: 'enforce_sharing_summaries',
  transcripts: 'enforce_sharing_transcripts',
};

export const MODEL_POLICY_CAPABILITY: BillingCapability =
  'enforce_model_policy';
export const MODEL_GATEWAY_CAPABILITY: BillingCapability =
  'custom_model_gateway';

export type EnforcementScopeCoverage = Record<EnforcedSyncScopeKey, boolean>;

export function canForceEnableUncoveredScopes(
  coverage: EnforcementScopeCoverage,
): boolean {
  return ENFORCED_SYNC_SCOPE_KEYS.some((key) => coverage[key]);
}

export function isScopeRequired(
  column: boolean | null,
  scope: EnforcedSyncScopeKey,
  coverage: EnforcementScopeCoverage,
): boolean {
  if (coverage[scope]) {
    return column === true;
  }
  return canForceEnableUncoveredScopes(coverage) && column !== false;
}

export const FULL_ENFORCEMENT_COVERAGE: EnforcementScopeCoverage = {
  metadata: true,
  plans: true,
  summaries: true,
  transcripts: true,
};

export function enforcementCoverageFromCapabilities(
  capabilities: readonly BillingCapability[],
): EnforcementScopeCoverage {
  const granted = new Set<BillingCapability>(capabilities);
  return {
    metadata: granted.has(ENFORCE_SHARING_CAPABILITY_BY_SCOPE.metadata),
    plans: granted.has(ENFORCE_SHARING_CAPABILITY_BY_SCOPE.plans),
    summaries: granted.has(ENFORCE_SHARING_CAPABILITY_BY_SCOPE.summaries),
    transcripts: granted.has(ENFORCE_SHARING_CAPABILITY_BY_SCOPE.transcripts),
  };
}

export interface OrganizationDetail {
  isPersonal?: boolean;
  id: string;
  name: string;
  viewerRole: OrganizationRole;
  members: OrganizationMember[];
  subTeams: OrganizationSubTeam[];
  usageStatsMinRole: OrganizationRole;
  canViewUsageStats: boolean;
  logoUrl: string | null;
  githubConnection: OrganizationGitHubConnectionDetail;
  enforcedSync?: EnforcedSyncScopes;
  enforceMemberDataSharing?: boolean;
  allowExternalContainerSharing?: boolean;
  allowPublicArtifactSharing?: boolean;
}

export interface OrganizationBrandingDetail {
  logoUrl: string | null;
}

export const ORGANIZATION_LOGO_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
] as const;

export type OrganizationLogoContentType =
  (typeof ORGANIZATION_LOGO_CONTENT_TYPES)[number];

export const ORGANIZATION_LOGO_MAX_BYTES = 5 * 1024 * 1024;

export function isOrganizationLogoContentType(
  value: unknown,
): value is OrganizationLogoContentType {
  return ORGANIZATION_LOGO_CONTENT_TYPES.some((type) => type === value);
}

export interface OrgLogoUploadUrlRequest {
  mimeType: OrganizationLogoContentType;
  size: number;
}

export interface OrgLogoUploadUrlResponse {
  filePath: string;
  uploadUrl: string;
}

export interface OrgLogoCommitRequest {
  filePath: string;
}

export const ORG_LOGO_UPLOAD_ERROR =
  'Unable to prepare organization logo upload.';

export const ORG_LOGO_COMMIT_ERROR = 'Unable to save organization logo.';

export const ORG_LOGO_MODERATION_ERROR = 'This image did not pass moderation.';

export interface OrganizationGitHubConnectionDetail {
  connected: boolean;
  accountLogin: string | null;
}

export type OrganizationExternalAgentAccessWire =
  | 'allowed'
  | 'read_only'
  | 'not_allowed';

export interface OrganizationConfigDetail {
  usageStatsMinRole: OrganizationRole;
  externalAgentAccess?: OrganizationExternalAgentAccessWire;
  applicable?: boolean;
  allowExternalContainerSharing: boolean;
  allowExternalLiveSharing?: boolean;
  allowPublicArtifactSharing?: boolean;
  enforceMemberModelPolicy: boolean;
  blockedModelIds: string[];
  reviewedModelIds: string[];
  enforceMemberModelGateway: boolean;
  modelGatewayDisplayName?: string | null;
  modelGatewayRevision?: string;
  modelGatewayBaseUrl: string | null;
  modelGatewayKind?: string | null;
  modelGatewayModels: ModelGatewayModel[];
  modelGatewayEnforced: boolean;
  modelGatewayPromptCachePassthrough: boolean;
  enforceMemberDataSharing: boolean;
  prohibitMemberProductAnalytics?: boolean;
  prohibitMemberErrorReports?: boolean;
  prohibitMemberSessionReplay?: boolean;
  prohibitMemberActiveUseSignal?: boolean;
  prohibitMemberFeatureFlagIdentity?: boolean;
  botDefaultMode?: string | null;
  botMaxMode?: string | null;
  enforcedSync: EnforcedSyncScopes;
}

export interface UpdateOrganizationConfigRequest {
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
}

export interface CreateOrganizationRequest {
  name: string;
}

export interface UpdateOrganizationRequest {
  name: string;
}

export interface AddMemberRequest {
  email: string;
  role?: OrganizationRole;
}

export interface IncomingTeamInvitation {
  id: string;
  organizationId?: string;
  organizationName: string;
  organizationTeamName: string | null;
  role: OrganizationRole;
  invitedByName: string;
  createdAt: string;
  expiresAt: string;
  enforcedSettings?: CanopyOrgEnforcedSettings[];
}

export type IncomingTeamInvitationAction = 'accept' | 'decline';

export interface ChangeMemberRoleRequest {
  role: OrganizationRole;
}

export interface CreateSubTeamRequest {
  name: string;
}

export interface RenameSubTeamRequest {
  name: string;
}

export interface SetSubTeamMembershipRequest {
  memberUserIds: string[];
}

export interface OrganizationLapsedInfo {
  trialEndedAt: string | null;
  lapseReason: OrgTeamsLapseReason | null;
  requiredPlanName: string | null;
}

export type OrganizationMemberProfileEditTarget =
  | { mode: 'self' }
  | { mode: 'org-member'; orgId: string; userId: string };

export interface OrgModelCatalogEntry {
  id: string;
  label: string;
  description?: string;
  recommendedHarness?: string;
}

export type OrganizationInviteState =
  | 'ACTIVE'
  | 'REDEEMED'
  | 'REVOKED'
  | 'DECLINED'
  | 'EXPIRED';

export type OrganizationInviteSeatPaymentState =
  | 'READY'
  | 'PROCESSING'
  | 'FAILED';

export interface OrganizationInvite {
  id: string;
  code: string;
  status: OrganizationInviteState;
  organizationId: string | null;
  organizationTeamName: string | null;
  role: OrganizationRole | null;
  invitedEmail: string | null;
  seatPaymentState: OrganizationInviteSeatPaymentState;
}

export type OrganizationOpenInvite = Omit<OrganizationInvite, 'id' | 'code'> & {
  externalId: string;
};

export interface OrganizationInviteListResponse {
  items: OrganizationOpenInvite[];
  nextCursor: string | null;
  enabled: boolean;
}

export interface OrganizationCreatedInvite extends OrganizationInvite {
  emailQueued: boolean;
  emailSuppressed: boolean;
  emailDeferred: boolean;
  role: OrganizationRole;
  delivery?: 'sent' | 'resent' | 'deferred-for-payment' | 'email-suppressed';
}

export const organizationRoleSchema = z.enum(['OWNER', 'ADMIN', 'MEMBER']);

const optionalNullableString = z.string().nullable().optional();

export const organizationSummaryShape = z.looseObject({
  id: z.string(),
  name: z.string(),
  role: organizationRoleSchema,
  memberCount: z.number(),
  subTeamCount: z.number(),
  logoUrl: optionalNullableString,
});

export const organizationMemberShape = z.looseObject({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  image: z.string().nullable(),
  role: organizationRoleSchema,
  subTeamIds: z.array(z.string()),
});

export const organizationSubTeamShape = z.looseObject({
  id: z.string(),
  name: z.string(),
  memberCount: z.number(),
});

export const organizationDetailShape = z.looseObject({
  id: z.string(),
  name: z.string(),
  viewerRole: organizationRoleSchema,
  members: z.array(organizationMemberShape),
  subTeams: z.array(organizationSubTeamShape),
  logoUrl: optionalNullableString,
});

export const organizationDetailSchema = settingsDtoSchema<OrganizationDetail>(
  organizationDetailShape,
);

const enforcedSyncScopeShape = z.boolean().nullable();

export const enforcedSyncScopesShape = z.looseObject({
  transcripts: enforcedSyncScopeShape,
  plans: enforcedSyncScopeShape,
  metadata: enforcedSyncScopeShape,
  summaries: enforcedSyncScopeShape,
});

export const modelGatewayModelShape = z.looseObject({
  id: z.string(),
  gatewayId: z.string(),
  label: z.string(),
  harness: z.enum(['claude', 'codex']),
  contextWindow: z.number(),
  supportedThinkingLevels: z.array(z.string()),
  toolSchemaProfile: z.enum(['standard', 'flat']),
});

export const organizationConfigDetailShape = z.looseObject({
  usageStatsMinRole: organizationRoleSchema,
  enforceMemberDataSharing: z.boolean(),
  allowExternalLiveSharing: z.boolean().optional(),
  allowPublicArtifactSharing: z.boolean().optional(),
  enforceMemberModelPolicy: z.boolean(),
  blockedModelIds: z.array(z.string()),
  reviewedModelIds: z.array(z.string()),
  enforceMemberModelGateway: z.boolean(),
  modelGatewayDisplayName: z.string().nullable().optional(),
  modelGatewayRevision: z.string().optional(),
  modelGatewayBaseUrl: z.string().nullable(),
  modelGatewayKind: z.string().nullable().optional(),
  modelGatewayModels: z.array(modelGatewayModelShape),
  modelGatewayEnforced: z.boolean(),
  modelGatewayPromptCachePassthrough: z.boolean(),
  enforcedSync: enforcedSyncScopesShape,
  prohibitMemberProductAnalytics: z.boolean().optional(),
  prohibitMemberErrorReports: z.boolean().optional(),
  prohibitMemberSessionReplay: z.boolean().optional(),
  prohibitMemberActiveUseSignal: z.boolean().optional(),
  prohibitMemberFeatureFlagIdentity: z.boolean().optional(),
  botDefaultMode: z.string().nullable().optional(),
  botMaxMode: z.string().nullable().optional(),
});

export const organizationConfigDetailSchema =
  settingsDtoSchema<OrganizationConfigDetail>(organizationConfigDetailShape);

export const incomingTeamInvitationShape = z.looseObject({
  id: z.string(),
  organizationId: z.string().optional(),
  organizationName: z.string(),
  organizationTeamName: z.string().nullable(),
  role: organizationRoleSchema,
  invitedByName: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

export const organizationLapsedInfoSchema = z.looseObject({
  trialEndedAt: z.string().nullable(),
  lapseReason: z
    .enum(['trial_ended', 'payment_failed', 'subscription_ended'])
    .nullable(),
  requiredPlanName: z.string().nullable(),
});

export const orgModelCatalogEntryShape = z.looseObject({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommendedHarness: z.string().optional(),
});

const inviteSeatPaymentStateSchema = z.enum(['READY', 'PROCESSING', 'FAILED']);

export const organizationInviteListShape = z.looseObject({
  enabled: z.boolean(),
  nextCursor: z.string().nullable(),
  items: z.array(
    z.looseObject({
      externalId: z.string(),
      status: z.enum(['ACTIVE', 'REDEEMED', 'REVOKED', 'DECLINED', 'EXPIRED']),
      organizationId: z.string().nullable(),
      organizationTeamName: z.string().nullable(),
      role: organizationRoleSchema.nullable(),
      invitedEmail: z.string().nullable(),
      seatPaymentState: inviteSeatPaymentStateSchema,
    }),
  ),
});

export const organizationCreatedInviteShape = z.looseObject({
  id: z.string(),
  code: z.string(),
  emailQueued: z.boolean(),
  emailSuppressed: z.boolean(),
  emailDeferred: z.boolean(),
  seatPaymentState: inviteSeatPaymentStateSchema,
  role: z.enum(['ADMIN', 'MEMBER']),
});
