import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { PublicShareVersion, ShareRemoteMetadata } from '../sharing';
export * from './dependencies';
export * from './first-iteration';
export * from './package';
export * from './package-manifest-text';
export * from './shared-pipeline-id';
export * from './public-pipeline-share-id';
export * from './packaged-pipeline-id';
export * from './workflow-provenance';
import type {
  PipelineDistributionMode,
  PipelinePackageSummary,
} from './package';
import type {
  WorkflowChangedByRow,
  WorkflowCreatedByRow,
} from './workflow-provenance';

export const API_PIPELINE_TRIGGER_TYPES = [
  'dispatch',
  'plan_ready',
  'task_ready',
  'workflow',
] as const;

export const PORTABLE_PIPELINE_TRIGGER_TYPES = [
  'dispatch',
  'plan_ready',
  'task_ready',
] as const satisfies readonly ApiPipelineTriggerType[];

export type PortablePipelineTriggerType =
  (typeof PORTABLE_PIPELINE_TRIGGER_TYPES)[number];

export function isPortablePipelineTriggerType(
  value: string,
): value is PortablePipelineTriggerType {
  return PORTABLE_PIPELINE_TRIGGER_TYPES.some((type) => type === value);
}

export function portablePipelineTriggerTypes(
  types: readonly string[],
): PortablePipelineTriggerType[] {
  return types.filter(isPortablePipelineTriggerType);
}

export function hasOnlyLocalPipelineTriggers(
  types: readonly string[] | undefined,
): boolean {
  return (
    types !== undefined &&
    types.length > 0 &&
    portablePipelineTriggerTypes(types).length === 0
  );
}

export type ApiPipelineTriggerType =
  (typeof API_PIPELINE_TRIGGER_TYPES)[number];
export type SharedPipelineTriggerType = ApiPipelineTriggerType;
export type PipelineTriggerType = ApiPipelineTriggerType;

export const PIPELINE_SHARE_SCOPES = [
  'private',
  'team',
  'organization',
] as const;

export type PipelineShareScope = (typeof PIPELINE_SHARE_SCOPES)[number];

export const PIPELINE_SHARE_PATH_PREFIX =
  MARKETPLACE_PUBLIC_SHARE_PREFIXES.pipeline;

export function pipelineSharePath(pipelineExternalId: string): string {
  return `${PIPELINE_SHARE_PATH_PREFIX}/${pipelineExternalId}`;
}

export interface SharedPipelinePublicShareInfo {
  externalId: string;
  pinnedContentHash: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

export const PIPELINE_EXECUTION_SCOPES = [
  'global',
  'directory',
  'worktree',
] as const;

export type PipelineExecutionScope = (typeof PIPELINE_EXECUTION_SCOPES)[number];

export interface CuratedPipelineOrigin {
  key: string;
  contentHash: string;
  revision: number;
  importedAt: string;
}

export interface PipelineIndexEntry {
  curatedOrigin?: CuratedPipelineOrigin;
  id: string;
  name: string;
  filename: string;
  description: string;
  icon: string;
  createdAt: string;
  updatedAt: string;
  triggerTypes?: PipelineTriggerType[];
  stepCount?: number;
  scopes?: PipelineExecutionScope[];
  remote?: ShareRemoteMetadata;
  revision?: number;
}

export type WorkflowScheduleTarget =
  | { kind: 'global' }
  | { kind: 'new_worktree' }
  | { kind: 'task'; taskId: string }
  | { kind: 'project' };

export interface WorkflowScheduleValues {
  inputs?: Record<string, string>;
  target?: WorkflowScheduleTarget;
  workspaceId?: string;
  repoId?: string;
  modelAliasPreferences?: Record<string, unknown>;
  pluginCollectionPreferences?: Record<string, unknown>;
}

export interface PipelineWorkflowPageInfo {
  agentGranted?: true;
  lastScheduleValues?: WorkflowScheduleValues;
  scheduleApproval?: PipelineScheduleApprovalFacts;
  owner?: string;
  agentTakeover?: PipelineAgentTakeoverFacts;
  browserStepApproval?: PipelineBrowserStepApprovalFacts;
}

export interface PipelineBrowserStepApprovalFacts extends PipelineSavedContentFacts {
  approved: boolean;
  sites: string[];
}

export interface PipelineAgentTakeoverFacts {
  scope: 'workflow' | 'schedule';
  saved?: PipelineSavedContentFacts;
}

export interface PipelineSavedContentFacts {
  revision: number;
  contentDigest: string;
  packageDigest: string | null;
}

export interface PipelineScheduleApprovalFacts extends PipelineSavedContentFacts {
  approved: boolean;
  automationPackage?: true;
}

export interface PipelineInfo extends PipelineIndexEntry {
  source: 'bundled' | 'user' | 'project' | 'shared' | 'curated';
  curatedKey?: string;
  curatedContentHash?: string;
  curatedRevision?: number;
  readonly: boolean;
  filePath?: string;
  serverId?: string;
  serverName?: string;
  serverBaseUrl?: string;
  remoteId?: string;
  canUpdate?: boolean;
  canDelete?: boolean;
  shareScope?: PipelineShareScope;
  owner?: PipelineShareOwner;
  createdBy?: SharedPipelineSummary['createdBy'];
  publicShare?: SharedPipelinePublicShareInfo | null;
  distributionMode?: PipelineDistributionMode;
  workflowPage?: PipelineWorkflowPageInfo;
  workflowCallers?: number;
  workflowTriggerCallers?: number;
  madeBy?: WorkflowCreatedByRow;
  changedBy?: WorkflowChangedByRow;
  textChecksum?: string;
}

export const CANOPY_ORGANIZATION_ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;

export type CanopyOrganizationRole = (typeof CANOPY_ORGANIZATION_ROLES)[number];

export function isCanopyOrganizationRole(
  value: unknown,
): value is CanopyOrganizationRole {
  return (
    typeof value === 'string' &&
    CANOPY_ORGANIZATION_ROLES.some((role) => role === value)
  );
}

export interface CanopyOrganizationSummary {
  id: string;
  name: string;
  automaticPersonalProjectConversionExcluded?: boolean;
  role?: CanopyOrganizationRole;
  logoUrl?: string | null;
  allowExternalContainerSharing?: boolean;
  createdAt: string;
  updatedAt: string;
  memberCount?: number;
}

export interface CanopyTeamSummary {
  id: string;
  name: string;
  organization: CanopyOrganizationSummary;
  createdAt: string;
  updatedAt: string;
  memberCount?: number;
}

export type PipelineOwnerApi =
  | (Extract<ResourceOwner, { type: 'user' | 'organization' }> & {
      name: string;
    })
  | (Extract<ResourceOwner, { type: 'team' }> & {
      name: string;
      organization: CanopyOrganizationSummary;
    });

export type PipelineShareOwner = PipelineOwnerApi;

export interface PipelineApiItem {
  id: string;
  name: string;
  description: string;
  icon: string;
  version: string;
  triggerTypes: ApiPipelineTriggerType[];
  scopes?: PipelineExecutionScope[];
  createdBy: { id: string; name: string };
  shareScope: PipelineShareScope;
  owner: PipelineOwnerApi;
  createdAt: string;
  updatedAt: string;
  canUpdate: boolean;
  canDelete: boolean;
  publicShare?: SharedPipelinePublicShareInfo | null;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

export interface PipelineApiDetail extends PipelineApiItem {
  rawPipeline: string;
  contentHash: string;
}

export interface PipelineApiListResponse {
  data: PipelineApiItem[];
  nextCursor: string | null;
}

export interface PipelineApiListQuery {
  limit?: number;
  cursor?: string;
  q?: string;
  triggerType?: ApiPipelineTriggerType;
  createdBy?: string;
}

export interface PipelineApiCreateRequest {
  rawPipeline: string;
  shareScope?: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  distributionMode?: PipelineDistributionMode;
  committedPackageUploadId?: string;
}

export interface PipelineApiUpdateRequest {
  rawPipeline: string;
  expectedContentHash?: string;
  shareScope?: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  distributionMode?: PipelineDistributionMode;
  committedPackageUploadId?: string;
  preservePackage?: boolean;
}

export type PipelineApiWriteRequest = PipelineApiCreateRequest;

export type SharedPipelineSummary = Omit<
  PipelineApiItem,
  'shareScope' | 'owner'
> & {
  shareScope?: PipelineShareScope;
  owner?: PipelineShareOwner;
};

export interface SharedPipelineDetail extends SharedPipelineSummary {
  rawPipeline: string;
  contentHash: string;
}

export interface ListSharedPipelinesRequest {
  serverId: string;
  limit?: number;
  cursor?: string;
  q?: string;
  triggerType?: SharedPipelineTriggerType;
  createdBy?: string;
}

export interface ListSharedPipelinesResponse {
  serverId: string;
  data: SharedPipelineSummary[];
  nextCursor: string | null;
}

export interface SharedPipelineGetRequest {
  serverId: string;
  remoteId: string;
}

export interface SharedPipelineWriteRequest {
  serverId: string;
  rawPipeline: string;
  shareScope?: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  distributionMode?: PipelineDistributionMode;
  committedPackageUploadId?: string;
  expectedContentHash?: string;
  revokePublicShare?: PublicShareVersion;
}

export interface SharedPipelineDeleteRequest {
  serverId: string;
  remoteId: string;
}

export interface PublishSharedPipelinePublicShareResponse {
  publicShare: SharedPipelinePublicShareInfo;
}

export interface ListSharedOrganizationsRequest {
  serverId: string;
  q?: string;
  limit?: number;
}

export interface ListSharedOrganizationsResponse {
  serverId: string;
  data: CanopyOrganizationSummary[];
}

export interface ListSharedTeamsRequest {
  id?: string;
  serverId: string;
  q?: string;
  limit?: number;
}

export interface ListSharedTeamsResponse {
  serverId: string;
  data: CanopyTeamSummary[];
}
