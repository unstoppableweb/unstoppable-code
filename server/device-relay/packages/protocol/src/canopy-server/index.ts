import type {
  CanopyOrganizationSummary,
  CanopyOrganizationRole,
  CanopyTeamSummary,
} from '../pipelines';
import { MEMORY_SEARCH_CAPABILITY } from '../memory';
import type { ModelLibraryAccess } from '../models/model-library-access';
import type { AiGatewayKind } from '../model-gateway/presets';
import type {
  AiGatewayHarness,
  AiGatewayThinkingLevel,
  AiGatewayToolSchemaProfile,
} from '../ai-gateway-models';

export const LEDGER_GLOBAL_CAPABILITY = 'ledger-global-v1';

export const AI_GATEWAY_LIST_CAPABILITY = 'ai-gateway-list-v1';

export const SKILL_CREATE_EXPECTED_AUDIENCE_CAPABILITY =
  'skill-create-expected-audience-v1';

export const SHARED_RUN_DELETE_BY_ID_CAPABILITY = 'shared-run-delete-by-id-v1';

export const CANOPY_SERVER_CAPABILITIES = [
  'account-v1',
  'resource-context-v1',
  'pipelines-crud-v1',
  'organizations-v1',
  'teams-v1',
  'skills-crud-v1',
  SKILL_CREATE_EXPECTED_AUDIENCE_CAPABILITY,
  'plugins-crud-v1',
  'agents-crud-v1',
  'collections-crud-v1',
  'plans-crud-v1',
  'runs-crud-v1',
  'run-comments-v1',
  SHARED_RUN_DELETE_BY_ID_CAPABILITY,
  'automations-crud-v1',
  'automations-target-requirements-v3',
  'automations-run-condition-v4',
  'automations-pipeline-dependencies-v5',
  'automations-pipeline-targets-v6',
  'automation-catalog-v1',
  'session-exports-v1',
  'shared-containers-v1',
  'shared-container-dismissals-v1',
  'shared-container-owner-departures-v1',
  'org-projects-v1',
  'org-member-code-projects-v1',
  'org-project-reclaim-v1',
  'org-shared-multi-repo-v1',
  'llm-proxy-v1',
  'oauth-links-v1',
  'model-routing-v1',
  'mcp-proxy-v1',
  'mcp-connections-v1',
  'mcp-connections-v2',
  MEMORY_SEARCH_CAPABILITY,
  LEDGER_GLOBAL_CAPABILITY,
  AI_GATEWAY_LIST_CAPABILITY,
] as const;

export const REQUIRED_CANOPY_SERVER_CAPABILITIES = [
  'account-v1',
  'pipelines-crud-v1',
  'organizations-v1',
  'teams-v1',
] as const;

export type CanopyServerCapability =
  (typeof CANOPY_SERVER_CAPABILITIES)[number];
export type RequiredCanopyServerCapability =
  (typeof REQUIRED_CANOPY_SERVER_CAPABILITIES)[number];

export interface CanopyServerAccountInfo {
  modelLibrary?: ModelLibraryAccess;
  id: string;
  name: string;
  email: string;
  role: 'VIEWER' | 'DEVELOPER' | 'ADMIN';
  image?: string;
}

export const ORG_ENFORCED_POLICY_KINDS = [
  'telemetry-sync',
  'model-policy',
  'model-gateway',
  'usage-data',
] as const;
export type OrgEnforcedPolicyKind = (typeof ORG_ENFORCED_POLICY_KINDS)[number];

export interface TelemetryEnforcedScopeMap {
  transcripts: boolean;
  plans: boolean;
  metadata: boolean;
  summaries?: boolean;
}

export interface TelemetrySyncEnforcedPolicy {
  kind: 'telemetry-sync';
  scopes: TelemetryEnforcedScopeMap;
  prohibitedScopes?: TelemetryEnforcedScopeMap;
}

export interface ModelPolicyEnforcedPolicy {
  kind: 'model-policy';
  blockedModelIds: string[];
  reviewedModelIds: string[];
}

export const MODEL_GATEWAY_MAX_MODELS = 100;
export const MODEL_GATEWAY_MAX_GATEWAYS = 10;
export const MODEL_GATEWAY_MAX_DISCOVERED_MODELS = 5000;
export const MODEL_GATEWAY_MAX_DISPLAY_NAME_LENGTH = 64;
export const MODEL_GATEWAY_MAX_ID_LENGTH = 256;
export const MODEL_GATEWAY_MAX_LABEL_LENGTH = 256;
export const MODEL_GATEWAY_MAX_BASE_URL_LENGTH = 2048;

export interface ModelGatewayModel {
  id: string;
  gatewayId: string;
  label: string;
  harness: AiGatewayHarness;
  contextWindow: number;
  supportedThinkingLevels: AiGatewayThinkingLevel[];
  toolSchemaProfile: AiGatewayToolSchemaProfile;
}

export interface ModelGatewayEnforcedPolicy {
  kind: 'model-gateway';
  displayName?: string;
  baseUrl: string;
  gatewayKind?: AiGatewayKind;
  models: ModelGatewayModel[];
  enforced: boolean;
  promptCachePassthrough: boolean;
  gatewayId?: string;
}

export interface UsageDataProhibitedFlows {
  productAnalytics: boolean;
  errorReports: boolean;
  sessionReplay: boolean;
  activeUseSignal: boolean;
  featureFlagIdentity: boolean;
}

export interface UsageDataEnforcedPolicy {
  kind: 'usage-data';
  prohibited: UsageDataProhibitedFlows;
}

export type CanopyOrgEnforcedPolicy =
  | TelemetrySyncEnforcedPolicy
  | ModelPolicyEnforcedPolicy
  | ModelGatewayEnforcedPolicy
  | UsageDataEnforcedPolicy;

export interface CanopyOrgEnforcedSettings {
  organizationId: string;
  organizationName: string;
  policies: CanopyOrgEnforcedPolicy[];
  modelGatewayEnforcementUnavailable?: true;
}

export function normalizeModelGatewayBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MODEL_GATEWAY_MAX_BASE_URL_LENGTH
  ) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      return null;
    }
    const canonicalPath = url.pathname.replace(/(?:\/v1|\/)+$/, '');
    const endpoint = `${url.origin}${canonicalPath}`;
    return endpoint.length > MODEL_GATEWAY_MAX_BASE_URL_LENGTH
      ? null
      : endpoint;
  } catch {
    return null;
  }
}

export interface CanopyOrgBillingState {
  organizationId: string;
  organizationName: string;
  teamsEntitled: boolean;
  trialEndedAt?: string;
}

export interface PersonalModelGatewayConfig {
  organizationId: string;
  enabled: boolean;
  baseUrl: string | null;
}

export interface OrganizationModelGatewayConfig {
  organizationId: string;
  enabled: boolean;
  configured: boolean;
  baseUrlFingerprint?: string;
  gateways?: OrganizationModelGatewayFingerprint[];
}

export interface OrganizationModelGatewayFingerprint {
  gatewayId: string;
  enabled: boolean;
  baseUrlFingerprint: string;
}

export interface CanopyAccountResponse {
  personalOrganizationId?: string;
  personalModelGateway?: {
    organizationId: string;
  } & ModelGatewayEnforcedPolicy;
  personalModelGateways?: ({
    organizationId: string;
  } & ModelGatewayEnforcedPolicy)[];
  personalModelGatewayConfig?: PersonalModelGatewayConfig;
  organizationModelGatewayConfigs?: OrganizationModelGatewayConfig[];
  account: CanopyServerAccountInfo;
  capabilities: readonly string[];
  organizations: CanopyOrganizationSummary[];
  teams: CanopyTeamSummary[];
  enforcedSettings?: CanopyOrgEnforcedSettings[];
  orgBillingStates?: CanopyOrgBillingState[];
  memorySearchOrganizationExternalId?: string;
  memorySearchOrganizationExternalIds?: string[];
}

export interface CanopyServerWellKnownResponse {
  capabilities: readonly string[];
}

export interface CanopyOrganizationsResponse {
  data: CanopyOrganizationSummary[];
}

export interface CanopyTeamsResponse {
  data: CanopyTeamSummary[];
}

export interface CanopyServerStatus {
  authenticated: boolean;
  capabilities: string[];
  missingCapabilities: string[];
  account: CanopyServerAccountInfo | null;
  organizations: CanopyOrganizationSummary[];
  teams: CanopyTeamSummary[];
  enforcedSettings?: CanopyOrgEnforcedSettings[];
  telemetryEnforcementUnavailable?: boolean;
  modelGatewayEnforcementUnavailable?: boolean;
  orgBillingStates?: CanopyOrgBillingState[];
  error: string | null;
}

export interface ValidateCanopyServerRequest {
  baseUrl: string;
  apiKey?: string;
  serverId?: string;
}

export const DATA_SHARING_OPT_IN_FEATURES = [
  'feed-activity',
  'statistics',
  'member-profiles',
  'leaderboards',
  'implemented-plans',
  'organization-memory',
  'shared-projects',
] as const;
export type DataSharingOptInFeature =
  (typeof DATA_SHARING_OPT_IN_FEATURES)[number];
export function isDataSharingOptInFeature(
  value: unknown,
): value is DataSharingOptInFeature {
  return (
    typeof value === 'string' &&
    DATA_SHARING_OPT_IN_FEATURES.some((feature) => feature === value)
  );
}
export type ViewerDataSharingScopeStatus =
  | 'shared'
  | 'private'
  | 'prohibited'
  | 'unknown';
export interface ViewerDataSharingStatus {
  viewerUserId: string;
  scopes: Record<keyof TelemetryEnforcedScopeMap, ViewerDataSharingScopeStatus>;
}

export function isViewerDataSharingStatus(
  value: unknown,
): value is ViewerDataSharingStatus {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  if (
    !('viewerUserId' in value) ||
    typeof value.viewerUserId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value.viewerUserId,
    )
  )
    return false;
  if (
    !('scopes' in value) ||
    typeof value.scopes !== 'object' ||
    value.scopes === null ||
    Array.isArray(value.scopes)
  )
    return false;
  const scopes = value.scopes;
  return ['metadata', 'plans', 'summaries', 'transcripts'].every((scope) => {
    const status: unknown = Reflect.get(scopes, scope);
    return (
      status === 'shared' ||
      status === 'private' ||
      status === 'prohibited' ||
      status === 'unknown'
    );
  });
}

export interface MemoryParticipationMember {
  userId: string;
  name: string | null;
  email: string;
  role: CanopyOrganizationRole;
  memoryEnabled: boolean;
  contributingRecently: boolean;
}
export function isMemoryParticipationMember(
  value: unknown,
): value is MemoryParticipationMember {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  return (
    'userId' in value &&
    typeof value.userId === 'string' &&
    'name' in value &&
    (value.name === null || typeof value.name === 'string') &&
    'email' in value &&
    typeof value.email === 'string' &&
    'role' in value &&
    (value.role === 'OWNER' ||
      value.role === 'ADMIN' ||
      value.role === 'MEMBER') &&
    'memoryEnabled' in value &&
    typeof value.memoryEnabled === 'boolean' &&
    'contributingRecently' in value &&
    typeof value.contributingRecently === 'boolean'
  );
}
