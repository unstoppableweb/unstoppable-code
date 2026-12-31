import type { AiGatewayConnectionResult } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  CreateOrgProjectsRequest,
  CreateOrgProjectsResponse,
  OrgProjectDetail,
  OrgProjectGrant,
  OrgProjectLifecycleRequest,
  OrgProjectLifecycleResult,
  OrgProjectPage,
  OrgProjectPreference,
  OrgProjectSummary,
  ReplaceOrgProjectGrantsRequest,
  UpdateOrgProjectRequest,
} from '@canopy/protocol/org-projects';
import type {
  FeedItemPermalinkResponse,
  FeedItemType,
  FeedPageResponse,
  ModelGatewayModel,
  WorktreeSummaryHistoryResponse,
} from '@canopy/protocol';
import type {
  MemoryParticipationMember,
  ViewerDataSharingStatus,
} from '@canopy/protocol';
import type {
  EnforcedSyncScopes,
  IncomingTeamInvitation,
  IncomingTeamInvitationAction,
  OrganizationConfigDetail,
  OrganizationDetail,
  OrganizationLogoContentType,
  OrganizationRole,
  OrganizationSummary,
  OrgModelCatalogEntry,
} from '@canopy/protocol/settings/organization';
import type {
  SubscriptionPricingResponse,
  TeamUsageResponse,
} from '@canopy/protocol/telemetry';
import type {
  BillingSummary,
  ChargePage,
  CreditsLedgerPage,
  CreditsSummary,
  InvoicePage,
} from '@canopy/protocol/settings/billing';
import type {
  GitHubRepositoryPickerPage,
  OrganizationRepositoriesRefreshResult,
  OrganizationRepositoryPage,
  SetOrganizationRepositoryHiddenRequest,
  SetOrganizationRepositoryHiddenResult,
} from '@canopy/protocol/settings/organization-repositories';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';

export const TEAM_API_ERROR_COPY = 'Something went wrong. Try again.';

export class TeamApiError extends Error {
  public readonly code: string | undefined;

  public readonly status: number;

  public readonly serverDetail: string | undefined;

  constructor(status: number, serverDetail?: string, code?: string) {
    super(TEAM_API_ERROR_COPY);
    this.name = 'TeamApiError';
    this.status = status;
    this.serverDetail = serverDetail;
    this.code = code;
  }
}

export type { MemoryParticipationMember, OrgModelCatalogEntry };

const INVALID_RESPONSE = 'Invalid server response';

export function toTeamApiError(error: unknown): unknown {
  if (!(error instanceof SettingsOperationError)) return error;
  if (error.code === 'invalid_response')
    return new TeamApiError(
      error.status ?? 200,
      INVALID_RESPONSE,
      error.serverCode,
    );
  if (error.status === undefined) return error;
  return new TeamApiError(
    error.status,
    error.toPayload().message,
    error.serverCode,
  );
}

async function settle<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error: unknown) {
    throw toTeamApiError(error);
  }
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value === undefined || value === null || value === ''
    ? undefined
    : value;
}

export async function listOrganizations(
  client: AccountOrganizationSettingsClient,
): Promise<OrganizationSummary[]> {
  const data = await settle(() => client.read('organization.list', {}));
  return data.organizations;
}

export async function createOrganization(
  client: AccountOrganizationSettingsClient,
  name: string,
): Promise<OrganizationDetail> {
  return settle(() => client.write('organization.create', { name }));
}

export async function getOrganizationDetail(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.read('organization.detail', { organizationId: orgId }),
  );
}

export async function renameOrganization(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  name: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.rename', { organizationId: orgId, name }),
  );
}

export async function uploadOrgLogo(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  file: Blob,
  mimeType: OrganizationLogoContentType,
): Promise<OrganizationDetail> {
  try {
    return await client.write('organization.logo.upload', {
      organizationId: orgId,
      mimeType,
      size: file.size,
      file,
    });
  } catch (error: unknown) {
    if (
      error instanceof SettingsOperationError &&
      error.serverCode === 'upload_failed'
    )
      throw error;
    throw toTeamApiError(error);
  }
}

export async function clearOrgLogo(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.logo.clear', { organizationId: orgId }),
  );
}

export async function deleteOrganization(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<void> {
  await settle(() =>
    client.write('organization.delete', { organizationId: orgId }),
  );
}

export async function changeMemberRole(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  memberId: string,
  role: OrganizationRole,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.members.updateRole', {
      organizationId: orgId,
      userId: memberId,
      role,
    }),
  );
}

export async function removeMember(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  memberId: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.members.remove', {
      organizationId: orgId,
      userId: memberId,
    }),
  );
}

export async function leaveOrganization(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<void> {
  await settle(() =>
    client.write('organization.leave', { organizationId: orgId }),
  );
}

export async function createSubTeam(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  name: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.teams.create', { organizationId: orgId, name }),
  );
}

export async function renameSubTeam(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  teamId: string,
  name: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.teams.rename', {
      organizationId: orgId,
      teamId,
      name,
    }),
  );
}

export async function deleteSubTeam(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  teamId: string,
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.teams.delete', {
      organizationId: orgId,
      teamId,
    }),
  );
}

export async function setSubTeamMembership(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  teamId: string,
  memberUserIds: string[],
): Promise<OrganizationDetail> {
  return settle(() =>
    client.write('organization.teams.setMembers', {
      organizationId: orgId,
      teamId,
      memberUserIds,
    }),
  );
}

export interface FetchTeamUsageParams {
  scope: 'organization' | 'team';
  teamId?: string;
  granularity: 'hour' | 'day' | 'week';
  startIso: string;
  endIso: string;
  userId?: string;
}

export async function fetchTeamUsage(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  params: FetchTeamUsageParams,
): Promise<TeamUsageResponse> {
  const teamId = nonEmpty(params.teamId);
  const userId = nonEmpty(params.userId);
  return settle(() =>
    client.read('organization.statistics.usage', {
      organizationId: orgId,
      scope: params.scope,
      granularity: params.granularity,
      startIso: params.startIso,
      endIso: params.endIso,
      ...(teamId === undefined ? {} : { teamId }),
      ...(userId === undefined ? {} : { userId }),
    }),
  );
}

export async function getOrganizationConfig(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.read('organization.settings.config', { organizationId: orgId }),
  );
}

export async function fetchMemoryParticipation(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<{ members: MemoryParticipationMember[] }> {
  const data = await settle(() =>
    client.read('organization.settings.memoryParticipation', {
      organizationId: orgId,
    }),
  );
  return { members: data.members };
}

export async function fetchViewerDataSharing(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<ViewerDataSharingStatus> {
  return settle(() =>
    client.read('organization.dataSharing.viewer', { organizationId: orgId }),
  );
}

export async function updateMemberMemoryParticipation(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  memberId: string,
  enabled: boolean,
): Promise<{ memoryEnabled: boolean }> {
  const data = await settle(() =>
    client.write('organization.members.memory.update', {
      organizationId: orgId,
      userId: memberId,
      enabled,
    }),
  );
  return { memoryEnabled: data.memoryEnabled };
}

export async function updateUsageStatsMinRole(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  usageStatsMinRole: OrganizationRole,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.usage.update', {
      organizationId: orgId,
      usageStatsMinRole,
    }),
  );
}

export async function getSubscriptionPlanPricing(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<SubscriptionPricingResponse> {
  return settle(() =>
    client.read('organization.settings.subscriptionPricing', {
      organizationId: orgId,
    }),
  );
}

export async function setSubscriptionPlanPriceOverride(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  planKey: string,
  monthlyPriceUsd: number | null,
): Promise<SubscriptionPricingResponse> {
  return settle(() =>
    client.write('organization.settings.subscriptionPricing.update', {
      organizationId: orgId,
      planKey,
      monthlyPriceUsd,
    }),
  );
}

export async function startGitHubConnect(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<{ installUrl: string }> {
  const data = await settle(() =>
    client.write('organization.github.connect', { organizationId: orgId }),
  );
  return { installUrl: data.installUrl };
}

export async function listOrganizationGitHubRepositories(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  options: { cursor?: string; query?: string } = {},
): Promise<GitHubRepositoryPickerPage> {
  const cursor = nonEmpty(options.cursor);
  const query = nonEmpty(options.query);
  return settle(() =>
    client.read('organization.github.repositories', {
      organizationId: orgId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(query === undefined ? {} : { query }),
    }),
  );
}

export async function disconnectGitHub(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<void> {
  await settle(() =>
    client.write('organization.github.disconnect', { organizationId: orgId }),
  );
}

export async function updateEnforceMemberDataSharing(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  enforceMemberDataSharing: boolean,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      enforceMemberDataSharing,
    }),
  );
}

export async function updateOrganizationBotModes(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  modes: {
    readonly botDefaultMode?: BotMode | null;
    readonly botMaxMode?: BotMode | null;
  },
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      ...modes,
    }),
  );
}

export type MemberUsageDataPolicyField =
  | 'prohibitMemberProductAnalytics'
  | 'prohibitMemberErrorReports'
  | 'prohibitMemberSessionReplay'
  | 'prohibitMemberActiveUseSignal'
  | 'prohibitMemberFeatureFlagIdentity';

export async function updateMemberUsageDataPolicy(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  field: MemberUsageDataPolicyField,
  prohibited: boolean,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      [field]: prohibited,
    }),
  );
}

export async function updateAllowPublicArtifactSharing(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  allowPublicArtifactSharing: boolean,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      allowPublicArtifactSharing,
    }),
  );
}

export async function fetchOrgModelCatalog(
  client: AccountOrganizationSettingsClient,
): Promise<OrgModelCatalogEntry[]> {
  const data = await settle(() =>
    client.read('organization.settings.modelCatalog', {}),
  );
  return data.models;
}

export async function updateEnforceMemberModelPolicy(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  enforceMemberModelPolicy: boolean,
  reviewedModelIds: readonly string[],
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      enforceMemberModelPolicy,
      reviewedModelIds: [...reviewedModelIds],
    }),
  );
}

export async function updateBlockedModelIds(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  blockedModelIds: readonly string[],
  reviewedModelIds: readonly string[],
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      blockedModelIds: [...blockedModelIds],
      reviewedModelIds: [...reviewedModelIds],
    }),
  );
}

function modelGatewayModelInput(model: ModelGatewayModel): ModelGatewayModel {
  return {
    id: model.id,
    gatewayId: model.gatewayId,
    label: model.label,
    harness: model.harness,
    contextWindow: model.contextWindow,
    supportedThinkingLevels: [...model.supportedThinkingLevels],
    toolSchemaProfile: model.toolSchemaProfile,
  };
}

export async function updateModelGatewayConfig(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  input: {
    enforceMemberModelGateway: boolean;
    modelGatewayBaseUrl: string | null;
    modelGatewayModels: readonly ModelGatewayModel[];
    modelGatewayEnforced: boolean;
    modelGatewayPromptCachePassthrough: boolean;
  },
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      enforceMemberModelGateway: input.enforceMemberModelGateway,
      modelGatewayBaseUrl: input.modelGatewayBaseUrl,
      modelGatewayModels: input.modelGatewayModels.map(modelGatewayModelInput),
      modelGatewayEnforced: input.modelGatewayEnforced,
      modelGatewayPromptCachePassthrough:
        input.modelGatewayPromptCachePassthrough,
    }),
  );
}

export async function updateAiGatewayConfig(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  input: {
    expectedModelGatewayRevision?: string;
    modelGatewayDisplayName?: string | null;
    modelGatewayBaseUrl?: string | null;
    modelGatewayKind?: AiGatewayKind;
    modelGatewayModels?: readonly ModelGatewayModel[];
    enforceMemberModelGateway?: boolean;
    modelGatewayEnforced?: boolean;
  },
): Promise<OrganizationConfigDetail> {
  const { modelGatewayModels, ...fields } = input;
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      ...fields,
      ...(modelGatewayModels === undefined
        ? {}
        : {
            modelGatewayModels: modelGatewayModels.map(modelGatewayModelInput),
          }),
    }),
  );
}

export async function connectOrganizationAiGateway(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  input: {
    baseUrl: string;
    kind?: AiGatewayKind;
    apiKey?: string;
    gatewayId?: string;
    saveKey?: boolean;
  },
): Promise<AiGatewayConnectionResult> {
  return settle(() =>
    client.write('organization.settings.ai-gateway.connect', {
      ...input,
      organizationId: orgId,
    }),
  );
}

export async function updateEnforcedSync(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  enforcedSync: EnforcedSyncScopes,
  enforceMemberDataSharing: boolean,
): Promise<OrganizationConfigDetail> {
  return settle(() =>
    client.write('organization.settings.policies.update', {
      organizationId: orgId,
      enforceMemberDataSharing,
      enforcedSync: {
        transcripts: enforcedSync.transcripts,
        plans: enforcedSync.plans,
        metadata: enforcedSync.metadata,
        summaries: enforcedSync.summaries,
      },
    }),
  );
}

export interface TeamFeedFilters {
  q?: string;
  types?: FeedItemType[];
  actorId?: string;
}

export async function getTeamFeed(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  cursor?: string,
  filters?: TeamFeedFilters,
): Promise<FeedPageResponse> {
  const pageCursor = nonEmpty(cursor);
  const q = nonEmpty(filters?.q);
  const types =
    filters?.types !== undefined && filters.types.length > 0
      ? [...filters.types]
      : undefined;
  const actorId = nonEmpty(filters?.actorId);
  return settle(() =>
    client.read('organization.feed.page', {
      organizationId: orgId,
      ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
      ...(q === undefined ? {} : { q }),
      ...(types === undefined ? {} : { types }),
      ...(actorId === undefined ? {} : { actorId }),
    }),
  );
}

export async function getTeamFeedItem(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  itemId: string,
): Promise<FeedItemPermalinkResponse> {
  return settle(() =>
    client.read('organization.feed.item', { organizationId: orgId, itemId }),
  );
}

export async function getWorktreeSummaryHistory(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  itemId: string,
  options?: { cursor?: string; limit?: number },
): Promise<WorktreeSummaryHistoryResponse> {
  const cursor = nonEmpty(options?.cursor);
  const limit = options?.limit;
  return settle(() =>
    client.read('organization.feed.summaryHistory', {
      organizationId: orgId,
      itemId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(typeof limit === 'number' ? { limit } : {}),
    }),
  );
}

export async function getOrgBillingSummary(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<BillingSummary> {
  return settle(() =>
    client.read('organization.billing.summary', { organizationId: orgId }),
  );
}

export interface BillingPageOpts {
  limit?: number;
  cursor?: string | null;
}

function orgPageInput(opts: BillingPageOpts): {
  limit?: number;
  cursor?: string;
} {
  const cursor = nonEmpty(opts.cursor);
  return {
    ...(typeof opts.limit === 'number' ? { limit: opts.limit } : {}),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export async function getOrgChargeHistory(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  opts: BillingPageOpts = {},
): Promise<ChargePage> {
  return settle(() =>
    client.read('organization.billing.history', {
      organizationId: orgId,
      ...orgPageInput(opts),
    }),
  );
}

export async function getOrgInvoices(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  opts: BillingPageOpts = {},
): Promise<InvoicePage> {
  return settle(() =>
    client.read('organization.billing.invoices', {
      organizationId: orgId,
      ...orgPageInput(opts),
    }),
  );
}

export async function getCreditsBalance(
  client: AccountOrganizationSettingsClient,
  orgId?: string,
): Promise<CreditsSummary> {
  const organizationId = nonEmpty(orgId);
  return settle(() =>
    organizationId === undefined
      ? client.read('account.billing.credits', {})
      : client.read('organization.billing.credits', { organizationId }),
  );
}

export async function getCreditsLedger(
  client: AccountOrganizationSettingsClient,
  orgId?: string,
  opts: BillingPageOpts = {},
): Promise<CreditsLedgerPage> {
  const organizationId = nonEmpty(orgId);
  const page = orgPageInput(opts);
  return settle(() =>
    organizationId === undefined
      ? client.read('account.billing.creditsLedger', page)
      : client.read('organization.billing.credits.ledger', {
          organizationId,
          ...page,
        }),
  );
}

export async function listIncomingInvitations(
  client: AccountOrganizationSettingsClient,
): Promise<IncomingTeamInvitation[]> {
  const data = await settle(() =>
    client.read('organization.invitations.incoming', {}),
  );
  return data.invitations;
}

export async function respondToInvitation(
  client: AccountOrganizationSettingsClient,
  inviteId: string,
  action: IncomingTeamInvitationAction,
): Promise<void> {
  await settle(() =>
    client.write('organization.invitations.respond', { inviteId, action }),
  );
}

function grantInput(grant: OrgProjectGrant): OrgProjectGrant {
  const principal = grant.principal;
  switch (principal.type) {
    case 'user':
      return {
        principal: { type: 'user', userId: principal.userId },
        defaultListed: grant.defaultListed,
      };
    case 'team':
      return {
        principal: { type: 'team', teamId: principal.teamId },
        defaultListed: grant.defaultListed,
      };
    case 'organization':
      return {
        principal: { type: 'organization' },
        defaultListed: grant.defaultListed,
      };
  }
}

function hasExclusiveOutcomeFields(
  response: CreateOrgProjectsResponse,
): boolean {
  return response.results.every((result) =>
    result.outcome === 'error'
      ? result.project === undefined
      : result.error === undefined,
  );
}

export async function listOrganizationProjects(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  view: 'management',
  query?: { cursor?: string; limit?: number },
): Promise<OrgProjectPage<OrgProjectDetail>>;
export async function listOrganizationProjects(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  view: 'member',
  query?: { cursor?: string; limit?: number },
): Promise<OrgProjectPage<OrgProjectSummary>>;
export async function listOrganizationProjects(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  view: 'management' | 'member',
  query: { cursor?: string; limit?: number } = {},
): Promise<
  OrgProjectPage<OrgProjectDetail> | OrgProjectPage<OrgProjectSummary>
> {
  const input = { organizationId: orgId, ...orgPageInput(query) };
  return view === 'management'
    ? settle(() => client.read('organization.projects.list', input))
    : settle(() => client.read('organization.projects.memberList', input));
}

export async function createOrganizationProjects(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  request: CreateOrgProjectsRequest,
): Promise<CreateOrgProjectsResponse> {
  const response = await settle(() =>
    client.write('organization.projects.create', {
      organizationId: orgId,
      ...(request.privateMemory === undefined
        ? {}
        : { privateMemory: request.privateMemory }),
      repositories: request.repositories.map((repository) => ({
        providerRepoId: repository.providerRepoId,
        owner: repository.owner,
        name: repository.name,
        ...(repository.defaultBranch === undefined
          ? {}
          : { defaultBranch: repository.defaultBranch }),
        ...(repository.displayName === undefined
          ? {}
          : { displayName: repository.displayName }),
      })),
      grants: request.grants.map(grantInput),
    }),
  );
  if (!hasExclusiveOutcomeFields(response)) {
    throw new TeamApiError(200, INVALID_RESPONSE);
  }
  return response;
}

export async function getOrganizationProject(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  projectId: string,
): Promise<OrgProjectDetail> {
  return settle(() =>
    client.read('organization.projects.get', {
      organizationId: orgId,
      projectId,
    }),
  );
}

export async function updateOrganizationProject(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  projectId: string,
  request: UpdateOrgProjectRequest,
): Promise<OrgProjectDetail> {
  return settle(() =>
    client.write('organization.projects.update', {
      organizationId: orgId,
      projectId,
      revision: request.revision,
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.description === undefined
        ? {}
        : { description: request.description }),
      ...(request.privateMemory === undefined
        ? {}
        : { privateMemory: request.privateMemory }),
    }),
  );
}

export async function replaceOrganizationProjectGrants(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  projectId: string,
  request: ReplaceOrgProjectGrantsRequest,
): Promise<OrgProjectDetail> {
  return settle(() =>
    client.write('organization.projects.grants.replace', {
      organizationId: orgId,
      projectId,
      authorizationVersion: request.authorizationVersion,
      grants: request.grants.map(grantInput),
      ...(request.confirmShare === undefined
        ? {}
        : { confirmShare: request.confirmShare }),
    }),
  );
}

export async function setOrganizationProjectPreference(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  projectId: string,
  preference: OrgProjectPreference,
): Promise<OrgProjectSummary> {
  return settle(() =>
    client.write('organization.projects.preference.set', {
      organizationId: orgId,
      projectId,
      preference,
    }),
  );
}

export async function applyOrganizationProjectLifecycle(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  projectId: string,
  request: OrgProjectLifecycleRequest,
): Promise<OrgProjectLifecycleResult> {
  return settle(() =>
    client.write('organization.projects.lifecycle', {
      organizationId: orgId,
      projectId,
      revision: request.revision,
      action: request.action,
    }),
  );
}

export async function listOrganizationRepositories(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  options: { cursor?: string; fresh?: boolean } = {},
): Promise<OrganizationRepositoryPage> {
  const cursor = nonEmpty(options.cursor);
  return settle(() =>
    client.read('organization.repositories.list', {
      organizationId: orgId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(options.fresh === true ? { fresh: true } : {}),
    }),
  );
}

export async function refreshOrganizationProjectsFromGitHub(
  client: AccountOrganizationSettingsClient,
  orgId: string,
): Promise<OrganizationRepositoriesRefreshResult> {
  return settle(() =>
    client.write('organization.repositories.refresh', {
      organizationId: orgId,
    }),
  );
}

export async function setOrganizationRepositoryHidden(
  client: AccountOrganizationSettingsClient,
  orgId: string,
  repositoryId: string,
  request: SetOrganizationRepositoryHiddenRequest,
): Promise<SetOrganizationRepositoryHiddenResult> {
  return settle(() =>
    client.write('organization.repositories.setHidden', {
      organizationId: orgId,
      repositoryId,
      hidden: request.hidden,
      ...(request.owner === undefined ? {} : { owner: request.owner }),
      ...(request.name === undefined ? {} : { name: request.name }),
    }),
  );
}
