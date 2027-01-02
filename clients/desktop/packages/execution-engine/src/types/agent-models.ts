import type { ChatModel } from './chat-models';
import type { ChatTabPluginSelections } from '../execution-types';
import {
  AGENT_DEFAULT_BASE_MODEL,
  AGENT_MODEL_PREFIX,
  formatAgentRouteModelId,
  isAgentDefaultBaseModel,
  parseAgentRouteModelId,
  type AgentShareScope,
  type SharedAgentDocument,
  type SharedAgentDetail,
  type SharedAgentPublicShareInfo,
  type ListSharedAgentsResponse,
} from '@canopy/protocol/agents';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackageInvocationDismissal,
  PipelinePackageReadiness,
} from './pipeline';
import type { PipelinePackageRef } from '@canopy/protocol/pipelines';
import type { PipelinePackageSummary } from '@canopy/protocol/pipelines';
import type {
  PublicShareVersion,
  ShareOperationResult,
} from '@canopy/protocol/sharing';

export {
  AGENT_DEFAULT_BASE_MODEL,
  AGENT_MODEL_PREFIX,
  formatAgentRouteModelId,
  isAgentDefaultBaseModel,
  parseAgentRouteModelId,
};

export const DEFAULT_HELPER_MODEL: ChatModel = 'sonnet';

export interface AgentModelDefinition {
  id: string;
  name: string;
  baseModel: ChatModel;
  instructions: string;
  pluginSelections: ChatTabPluginSelections;
  createdAt: string;
  updatedAt: string;
  remoteId?: string;
  remoteAccountId?: string;
  importedFromRemoteId?: string;
  importedContentHash?: string;
  contentHash?: string;
  remoteContentHash?: string;
  publicShareExternalId?: string;
  publicShareContentHash?: string;
}

export interface AgentModelRegistryEntry {
  id: string;
  name: string;
  baseModel: ChatModel;
  instructions: string;
  pluginSelections: ChatTabPluginSelections;
  createdAt: string;
  updatedAt: string;
  available: boolean;
  unavailableReason?: 'base_model_unavailable';
}

export function normalizeAgentModelSlug(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'agent';
}

export function agentModelIdFromSlug(slug: string): string {
  return `${AGENT_MODEL_PREFIX}${slug}`;
}

export function deriveAgentModelSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'agent';
}

export function isValidAgentModelSlug(slug: string): boolean {
  return /^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(slug);
}

export function resolveAgentModelIdCollision(
  baseId: string,
  usedIds: Iterable<string>,
): string {
  const used = usedIds instanceof Set ? usedIds : new Set(usedIds);
  if (!used.has(baseId)) {
    return baseId;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseId}_${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
}

export interface SaveAgentModelRequest {
  id?: string;
  name: string;
  modelIdSlug?: string;
  baseModel: ChatModel;
  instructions: string;
  pluginSelections: ChatTabPluginSelections;
}

export interface DeleteAgentModelRequest {
  id: string;
  importedShare?: { remoteId: string; contentHash: string };
}

export interface ListAgentModelsResponse {
  agents: AgentModelDefinition[];
}

export interface ImportSharedAgentRequest {
  agentId: string;
  installMissing?: boolean;
  reviewedAgent?: SharedAgentDetail;
}

export interface AnalyzeAgentCapabilityPackageRequest {
  agentModelId: string;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
}

export interface CommitAgentCapabilityPackageRequest {
  analysisId: string;
  selectedOptionalResourceIds?: string[];
}

export interface CommitAgentCapabilityPackageResponse {
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}

export interface ImportSharedAgentResponse {
  agent: AgentModelDefinition;
  requestedId: string;
  finalId: string;
  idChanged: boolean;
}

export interface SharedAgentImportReadiness {
  agent: SharedAgentDetail;
  matchedRefs: string[];
  unmatchedRefs: string[];
  requirements: PipelinePackageReadiness['requirements'];
}

export interface ListSharedAgentsRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface CreateSharedAgentRequest {
  agent: SharedAgentDocument;
  shareScope?: AgentShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface UpdateSharedAgentRequest {
  agentId: string;
  agent: SharedAgentDocument;
  expectedContentHash?: string;
  shareScope?: AgentShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
  revokePublicShare?: PublicShareVersion;
}

export interface DeleteSharedAgentRequest {
  agentId: string;
}

export interface DetectPublicAgentRequest {
  agent: SharedAgentDocument;
  externalId: string;
  contentHash: string;
  package?: PipelinePackageSummary;
}

export interface ImportPublicAgentRequest {
  agent: SharedAgentDocument;
  externalId: string;
  contentHash: string;
  package?: PipelinePackageSummary;
  installMissing?: boolean;
}

export interface UninstallPublicAgentRequest {
  agentId: string;
  externalId: string;
  contentHash: string;
}

export interface AgentModelsAPI {
  list(): Promise<ListAgentModelsResponse>;
  get(id: string): Promise<AgentModelDefinition | null>;
  save(request: SaveAgentModelRequest): Promise<AgentModelDefinition>;
  delete(request: DeleteAgentModelRequest): Promise<void>;
  importShared(
    request: ImportSharedAgentRequest,
  ): Promise<ImportSharedAgentResponse>;
  inspectImport(agentId: string): Promise<SharedAgentImportReadiness>;
  analyzeCapabilityPackage(
    request: AnalyzeAgentCapabilityPackageRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitCapabilityPackage(
    request: CommitAgentCapabilityPackageRequest,
  ): Promise<ShareOperationResult<CommitAgentCapabilityPackageResponse>>;
  detectPublic(
    request: DetectPublicAgentRequest,
  ): Promise<AgentModelDefinition | null>;
  inspectPublic(
    request: DetectPublicAgentRequest,
  ): Promise<PipelinePackageReadiness>;
  importPublic(
    request: ImportPublicAgentRequest,
  ): Promise<AgentModelDefinition>;
  uninstallPublic(request: UninstallPublicAgentRequest): Promise<void>;

  listShared(
    request: ListSharedAgentsRequest,
  ): Promise<ListSharedAgentsResponse>;
  getShared(agentId: string): Promise<SharedAgentDetail>;
  createShared(
    request: CreateSharedAgentRequest,
  ): Promise<ShareOperationResult<SharedAgentDetail>>;
  updateShared(
    request: UpdateSharedAgentRequest,
  ): Promise<ShareOperationResult<SharedAgentDetail>>;
  deleteShared(request: DeleteSharedAgentRequest): Promise<void>;
  publishPublicShare(agentId: string): Promise<SharedAgentPublicShareInfo>;
  revokePublicShare(agentId: string): Promise<void>;

  onChanged(callback: () => void): () => void;
}

export type {
  AgentShareActor,
  AgentShareOwner,
  AgentShareScope,
  ListSharedAgentsResponse,
  SharedAgentDetail,
  SharedAgentDocument,
  SharedAgentSummary,
  SharedAgentPublicShareInfo,
} from '@canopy/protocol/agents';

export {
  AGENT_SHARE_SCOPES,
  MAX_SHARED_AGENT_BYTES,
  SHARED_AGENT_API_VERSION,
} from '@canopy/protocol/agents';
