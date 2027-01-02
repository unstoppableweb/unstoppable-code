import type { ShareOperationResult } from '@canopy/protocol/sharing';
import type {
  ApplyCollectionUpdateRequest,
  ApplyCollectionUpdateResult,
  DuplicateLocalCollectionRequest,
  CollectionConfig,
  CollectionIndexEntry,
  CollectionShareScope,
  ListSharedCollectionsResponse,
  SharedCollectionCustomSkillPayload,
  SharedCollectionDetail,
  SharedCollectionPublicShareInfo,
} from '@canopy/protocol/collections';
import type {
  PipelinePackageEnvironmentRequirement,
  PipelinePackageRef,
} from '@canopy/protocol/pipelines';
import type {
  PipelinePackageAnalysisSummary,
  PipelinePackageInvocationDismissal,
  PipelinePackageReadiness,
} from '@canopy/execution-engine/types/pipeline';

export interface CollectionIndexFile {
  version: 2;
  entrySchema?: 2;
  memberCountsSchema?: 1;
  authorLinkSchema?: 1;
  collections: CollectionIndexEntry[];
}

export interface CollectionConfigFile {
  version: 2;
  collection: CollectionConfig;
}

export interface ListSharedCollectionsRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface CreateSharedCollectionRequest {
  sourceCollectionId?: string;
  rawCollection: string;
  customSkills?: SharedCollectionCustomSkillPayload[];
  shareScope?: CollectionShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface UpdateSharedCollectionRequest {
  sourceCollectionId?: string;
  collectionId: string;
  rawCollection: string;
  customSkills?: SharedCollectionCustomSkillPayload[];
  expectedContentHash?: string;
  shareScope?: CollectionShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef | null;
  committedPackageUploadId?: string;
}

export interface AnalyzeCollectionCapabilityPackageRequest {
  collectionId: string;
  rawCollection: string;
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
}

export interface CommitCollectionCapabilityPackageRequest {
  analysisId: string;
  selectedOptionalResourceIds?: string[];
}

export interface InstallCollectionCapabilityPackageRequest {
  collectionId: string;
  localCollectionId?: string;
  createCollection?: Pick<
    CollectionConfig,
    'name' | 'description' | 'sharedSource'
  >;
  packageRef: PipelinePackageRef;
  fromPublicShare?: boolean;
}

export interface InstallCollectionCapabilityPackageResult {
  collection: CollectionConfig;
  installedSkills: Array<{ name: string; localName: string }>;
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  unmetRequirements: PipelinePackageEnvironmentRequirement[];
  uninstalledResourceLabels: string[];
  keptLocalFiles: string[];
}

export interface SharedCollectionImportReadiness {
  collection: SharedCollectionDetail;
  requirements: PipelinePackageReadiness['requirements'];
}

export interface DeleteSharedCollectionRequest {
  collectionId: string;
}

export interface CollectionsAPI {
  loadIndex(): Promise<CollectionIndexEntry[]>;
  loadCollection(id: string): Promise<CollectionConfig | null>;
  saveCollection(
    collection: Partial<CollectionConfig> & { name: string },
  ): Promise<CollectionConfig>;
  deleteCollection(id: string): Promise<void>;
  duplicateCollection(
    request: DuplicateLocalCollectionRequest,
  ): Promise<CollectionConfig>;
  applySharedUpdate(
    request: ApplyCollectionUpdateRequest,
  ): Promise<ApplyCollectionUpdateResult>;

  listShared(
    request: ListSharedCollectionsRequest,
  ): Promise<ListSharedCollectionsResponse>;
  getShared(collectionId: string): Promise<SharedCollectionDetail>;
  createShared(
    request: CreateSharedCollectionRequest,
  ): Promise<ShareOperationResult<SharedCollectionDetail>>;
  updateShared(
    request: UpdateSharedCollectionRequest,
  ): Promise<ShareOperationResult<SharedCollectionDetail>>;
  deleteShared(request: DeleteSharedCollectionRequest): Promise<void>;
  publishPublicShare(
    collectionId: string,
  ): Promise<SharedCollectionPublicShareInfo>;
  revokePublicShare(collectionId: string): Promise<void>;
  analyzeCapabilityPackage(
    request: AnalyzeCollectionCapabilityPackageRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitCapabilityPackage(
    request: CommitCollectionCapabilityPackageRequest,
  ): Promise<
    ShareOperationResult<{
      capabilityPackage: PipelinePackageRef;
      committedPackageUploadId: string;
    }>
  >;
  installCapabilityPackage(
    request: InstallCollectionCapabilityPackageRequest,
  ): Promise<InstallCollectionCapabilityPackageResult>;
}

export type {
  ApplyCollectionUpdateRequest,
  ApplyCollectionUpdateResult,
  DuplicateLocalCollectionRequest,
  CollectionConfig,
  CollectionIndexEntry,
  CollectionMcpRef,
  CollectionPluginRef,
  CollectionShareOwner,
  CollectionShareScope,
  CollectionSkillRef,
  ListSharedCollectionsResponse,
  SharedCollectionCustomSkillItem,
  SharedCollectionCustomSkillPayload,
  SharedCollectionDetail,
  SharedCollectionDocument,
  SharedCollectionItem,
  SharedCollectionItemCounts,
  SharedCollectionPublicShareInfo,
  SharedCollectionSummary,
  SharedCollectionWriteDocument,
  SharedCollectionWriteItem,
} from '@canopy/protocol/collections';

export {
  COLLECTION_SHARE_SCOPES,
  MAX_SHARED_COLLECTION_BYTES,
  MCP_SHARE_BLOCKED_MESSAGE,
  validateSharedCollectionDocument,
} from '@canopy/protocol/collections';
