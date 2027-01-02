import type {
  CloudCopyAudience,
  SaveCustomSkillRequest,
  SkillFileContentResponse,
  SkillFilesResponse,
  WriteRawSkillRequest,
  WriteRawSkillResult,
} from '@canopy/core-runtime/node/catalog/skill-store/types';
import type {
  FetchAvailableSkillsResponse,
  InstalledSkillInfo,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  SkillContentResponse,
  SkillShareScope,
  SkillUpdateProgress,
} from '@canopy/protocol/skills';
import type { PipelinePackageRef } from '@canopy/protocol/pipelines';
import type {
  PublicShareVersion,
  ShareOperationResult,
} from '@canopy/protocol/sharing';
import type { PublisherSkillSummary } from '@canopy/protocol';

import type {
  IPCResult,
  IPCResultWithAppError,
  PipelinePackageAnalysisSummary,
  PipelinePackageInvocationDismissal,
  PipelinePackageReadiness,
} from '@canopy/execution-engine/types/pipeline';

export interface DesktopPublisherSkill extends PublisherSkillSummary {
  installedSkillName?: string;
  installedPackageDigest?: string;
}

export interface DesktopSharedSkillDetail extends SharedSkillDetail {
  installedCopyIds?: string[];
}

export type {
  AvailableSkill,
  FetchAvailableSkillsResponse,
  InstalledSkillInfo,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  SharedSkillSummary,
  SkillContentResponse,
  SkillRiskInfo,
  SkillRiskLevel,
  SkillShareOwner,
  SkillShareScope,
  SkillUpdateProgress,
  SkillUpdateProgressStatus,
} from '@canopy/protocol/skills';

export interface ListSharedSkillsRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface CreateSharedSkillRequest {
  sourceSkillId?: string;
  rawSkill: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef;
  committedPackageUploadId?: string;
  expectedSourceSha256?: string;
  expectedAudience?: CloudCopyAudience;
}

export interface UpdateSharedSkillRequest {
  sourceSkillId?: string;
  skillId: string;
  rawSkill: string;
  expectedContentHash?: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef;
  committedPackageUploadId?: string;
  preservePackage?: boolean;
  revokePublicShare?: PublicShareVersion;
  expectedSourceSha256?: string;
  expectedAudience?: CloudCopyAudience;
  expectedCurrentPackageDigest?: string | null;
}

export interface DeleteSharedSkillRequest {
  skillId: string;
}

export {
  MAX_SHARED_SKILL_BYTES,
  SHARED_SKILL_API_VERSION,
  SKILL_SHARE_SCOPES,
} from '@canopy/protocol/skills';

export type {
  PublicShareSkillOrigin,
  SaveCustomSkillRequest,
  SkillEditableFile,
  SkillFileContentResponse,
  SkillFilesResponse,
  SkillLockEntry,
  SkillLockFile,
  SkillWriteFailureCode,
  SourceMetadata,
  WriteRawSkillRequest,
  WriteRawSkillResult,
} from '@canopy/core-runtime/node/catalog/skill-store/types';

export interface RecordSkillShareOriginRequest {
  localId: string;
  originExternalId: string;
  contentHash: string;
}

export interface SkillsAPI {
  listMarketplace(): Promise<DesktopPublisherSkill[]>;
  loadSkills(): Promise<IPCResult<InstalledSkillInfo[]>>;
  fetchAvailable(
    source: string,
  ): Promise<IPCResult<FetchAvailableSkillsResponse>>;
  installSkills(
    source: string,
    skillNames: string[],
  ): Promise<IPCResultWithAppError<void>>;
  removeSkill(sourceId: string, skillName: string): Promise<IPCResult<void>>;
  updateSkill(
    sourceId: string,
    skillName: string,
  ): Promise<IPCResultWithAppError<void>>;
  checkUpdates(): Promise<IPCResult<Record<string, boolean>>>;
  onUpdateProgress(
    callback: (progress: SkillUpdateProgress) => void,
  ): () => void;
  onChanged(callback: () => void): () => void;
  readContent(
    sourceId: string,
    skillName: string,
  ): Promise<IPCResult<SkillContentResponse>>;
  listFiles(
    sourceId: string,
    skillName: string,
  ): Promise<IPCResult<SkillFilesResponse>>;
  readFile(
    sourceId: string,
    skillName: string,
    filePath: string,
  ): Promise<IPCResult<SkillFileContentResponse>>;
  saveCustomSkill(
    payload: SaveCustomSkillRequest,
  ): Promise<IPCResultWithAppError<{ name: string }>>;

  readRawSkill(skillId: string): Promise<string>;
  writeRawSkill(input: WriteRawSkillRequest): Promise<WriteRawSkillResult>;

  listShared(
    request: ListSharedSkillsRequest,
  ): Promise<ListSharedSkillsResponse>;
  getShared(skillId: string): Promise<DesktopSharedSkillDetail>;
  createShared(
    request: CreateSharedSkillRequest,
  ): Promise<ShareOperationResult<SharedSkillDetail>>;
  updateShared(
    request: UpdateSharedSkillRequest,
  ): Promise<ShareOperationResult<SharedSkillDetail>>;
  deleteShared(request: DeleteSharedSkillRequest): Promise<void>;
  publishPublicShare(skillId: string): Promise<SharedSkillPublicShareInfo>;
  revokePublicShare(skillId: string): Promise<void>;

  analyzeCapabilityPackage(
    request: AnalyzeSkillCapabilityPackageRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitCapabilityPackage(
    request: CommitSkillCapabilityPackageRequest,
  ): Promise<ShareOperationResult<CommitSkillCapabilityPackageResponse>>;
  installCapabilityPackage(
    request: InstallSkillCapabilityPackageRequest,
  ): Promise<InstallSkillCapabilityPackageResult>;
  getDependencyReadiness(
    request: SkillDependencyReadinessRequest,
  ): Promise<PipelinePackageReadiness>;
  recordShareOrigin(request: RecordSkillShareOriginRequest): Promise<void>;
}

export interface InstallSkillCapabilityPackageRequest {
  remoteId: string;
  skillName: string;
  primaryRootName: string;
  packageRef: PipelinePackageRef;
  publicShare?: boolean;
}

export interface InstallSkillCapabilityPackageResult {
  supportingFilesComplete?: boolean;
  supportingFileCount: number;
  installedDependencies: Array<{ name: string; localName: string }>;
  uninstalledResourceLabels: string[];
  keptLocalFiles: string[];
}

export interface SkillDependencyRef {
  kind: 'mcp' | 'plugin';
  name: string;
}

export interface SkillDependencyReadinessRequest {
  dependencies: SkillDependencyRef[];
}

export interface AnalyzeSkillCapabilityPackageRequest {
  sourceId: string;
  skillName: string;
  rawSkill: string;
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
}

export interface CommitSkillCapabilityPackageRequest {
  analysisId: string;
  selectedOptionalResourceIds?: string[];
}

export interface CommitSkillCapabilityPackageResponse {
  capabilityPackage: PipelinePackageRef;
  committedPackageUploadId: string;
}
