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

/** A published listing plus this device's existing, context-visible install. */
export interface DesktopPublisherSkill extends PublisherSkillSummary {
  installedSkillName?: string;
  installedPackageDigest?: string;
}

/** Authorized source plus receipt identity, independent of readable inventory rows. */
export interface DesktopSharedSkillDetail extends SharedSkillDetail {
  /**
   * Present under scoped enforcement. Empty means a successful lookup found
   * no receipt; nonempty IDs may name missing files and require recovery.
   * Missing means receipt-aware detection is unsupported on this receiver.
   */
  installedCopyIds?: string[];
}

// Re-export the shared-skill wire shapes so renderer modules can import them
// from `@canopy/desktop-shared/types/skills` rather than reaching directly
// into the protocol package.
//
// NOTE: the request shapes (`ListSharedSkillsRequest`,
// `CreateSharedSkillRequest`, `UpdateSharedSkillRequest`,
// `DeleteSharedSkillRequest`) are redeclared locally below WITHOUT
// `serverId`. The desktop app is bound to a single Canopy Cloud backend so
// the local IPC layer must not carry server identity. The wire-side
// `serverId`-carrying types in `@canopy/protocol/skills` are unchanged and
// still describe the contract between desktop and Canopy Cloud (and `apps/web`).
//
// The neutral local-skill catalog shapes (`InstalledSkillInfo`,
// `AvailableSkill`, risk info, content/progress responses) also live in
// `@canopy/protocol/skills` and are re-exported here unchanged — do NOT
// redefine them locally. The skill store owns the filesystem and authoring
// types. Desktop keeps the local requests and preload `SkillsAPI` here.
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

/**
 * Desktop-local request to list shared skills from the configured Canopy
 * Cloud backend.
 */
export interface ListSharedSkillsRequest {
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

/**
 * Desktop-local request to create a shared skill on the configured Canopy
 * Cloud backend.
 */
export interface CreateSharedSkillRequest {
  sourceSkillId?: string;
  /**
   * Raw SKILL.md content. The server hashes and persists this verbatim — it
   * must not be re-serialized or pre-parsed by clients.
   */
  rawSkill: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  /**
   * Capability package published alongside this skill. Linked beside the row
   * rather than embedded, because the server hashes `rawSkill` verbatim and
   * that hash has to round-trip.
   */
  capabilityPackage?: PipelinePackageRef;
  /** Committed capability-package upload that authorizes the link. */
  committedPackageUploadId?: string;
  /**
   * SHA-256 hex of the SKILL.md the caller checked. The bytes sent must match
   * it, so a file edited after the check never uploads (CAN-6176).
   */
  expectedSourceSha256?: string;
  /**
   * Who the person agreed would see the copy (CAN-7037). The cloud refuses
   * (409 `audience_changed`) to return or relink an identical skill the
   * account already has that reaches anyone else.
   */
  expectedAudience?: CloudCopyAudience;
}

/**
 * Desktop-local request to update a shared skill on the configured Canopy
 * Cloud backend.
 */
export interface UpdateSharedSkillRequest {
  /** Local source required when resource-context enforcement is enabled. */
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
  /** As on {@link CreateSharedSkillRequest}. */
  expectedSourceSha256?: string;
  /**
   * Who the person was told sees the copy; the cloud refuses the update
   * (409 `audience_changed`) when that is no longer so.
   */
  expectedAudience?: CloudCopyAudience;
  /** As on the protocol's UpdateSharedSkillRequest. */
  expectedCurrentPackageDigest?: string | null;
}

/**
 * Desktop-local request to delete a shared skill on the configured Canopy
 * Cloud backend.
 */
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
  /** Fires when an agent changes local skills in Electron main. */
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

  // -------------------------------------------------------------------------
  // Raw SKILL.md helpers used by the share/import flow.
  //
  // `readRawSkill` returns the exact SKILL.md bytes as a UTF-8 string — no
  // parsing, frontmatter normalization, or trimming. This is what the share
  // flow hashes and sends as `rawSkill`. The existing `readContent` API
  // returns parsed frontmatter/body and must not be used to build share
  // payloads.
  //
  // `writeRawSkill` writes the supplied `rawSkill` bytes verbatim to a new or
  // existing local custom-skill SKILL.md (resolving name collisions per the
  // backend's naming rules) and returns the resulting local id/name. It is
  // the canonical persistence path for shared-skill import; it must not
  // re-serialize or alter the content.
  // Under scoped enforcement main reloads authorized source bytes. Existing
  // receipts require explicit `replaceInstalled` review; replacement never
  // allocates another name. Protocol 8 gates this destructive request remotely.
  //
  // Raw reads support built-ins, `custom:app`, and lock-backed local-filesystem
  // installs. Writes remain confined to `custom:app`.
  // -------------------------------------------------------------------------
  readRawSkill(skillId: string): Promise<string>;
  writeRawSkill(input: WriteRawSkillRequest): Promise<WriteRawSkillResult>;

  // -------------------------------------------------------------------------
  // Shared (Canopy Cloud) skill CRUD.
  //
  // Each handler proxies to the configured Canopy Cloud backend. Resolved
  // errors are surfaced via promise rejection; success responses contain the
  // parsed wire DTO. Create, update and package commit resolve a
  // `ShareOperationResult` instead so structured failures survive IPC.
  // -------------------------------------------------------------------------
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

  // -------------------------------------------------------------------------
  // Capability package.
  //
  // Analyze what travels with this skill (its own folder, anything its
  // instructions invoke, and the MCP/plugin names they reference), then commit
  // the reviewed result and hand the returned ref to `createShared`/
  // `updateShared`. A skill with nothing extra to carry simply shares without
  // one, which is the definition-only path.
  // -------------------------------------------------------------------------
  analyzeCapabilityPackage(
    request: AnalyzeSkillCapabilityPackageRequest,
  ): Promise<PipelinePackageAnalysisSummary>;
  cancelCapabilityPackageAnalysis(analysisId: string): Promise<void>;
  commitCapabilityPackage(
    request: CommitSkillCapabilityPackageRequest,
  ): Promise<ShareOperationResult<CommitSkillCapabilityPackageResponse>>;
  /**
   * Copy a shared skill's packaged files into the local skill the import just
   * wrote, plus any skills it invokes. Call after `writeRawSkill`: the SKILL.md
   * bytes are the hashed source of truth and are never re-written from here.
   */
  installCapabilityPackage(
    request: InstallSkillCapabilityPackageRequest,
  ): Promise<InstallSkillCapabilityPackageResult>;
  /**
   * Whether this machine has the MCP servers and plugins a shared skill
   * names. Local only; shown to a recipient before they install.
   */
  getDependencyReadiness(
    request: SkillDependencyReadinessRequest,
  ): Promise<PipelinePackageReadiness>;
  recordShareOrigin(request: RecordSkillShareOriginRequest): Promise<void>;
}

export interface InstallSkillCapabilityPackageRequest {
  /** Server-side shared skill id, or the public share's external id. */
  remoteId: string;
  /** Local skill folder the SKILL.md bytes were already written to. */
  skillName: string;
  /** Root name the package used for the shared skill itself. */
  primaryRootName: string;
  packageRef: PipelinePackageRef;
  publicShare?: boolean;
}

export interface InstallSkillCapabilityPackageResult {
  /** False when different recipient supporting files were kept; retry remains available. */
  supportingFilesComplete?: boolean;
  /** Supporting files copied beside the imported skill's SKILL.md. */
  supportingFileCount: number;
  /**
   * Skills the shared one invokes, installed alongside it. `localName` differs
   * from `name` when the recipient already had a skill by that name.
   */
  installedDependencies: Array<{ name: string; localName: string }>;
  /**
   * Packaged resources the install could not turn into a local skill — plugin
   * skills, commands, and agents, which belong to a plugin rather than to the
   * skill library. They stay verified in the package cache and are named here
   * instead of being dropped silently.
   */
  uninstalledResourceLabels: string[];
  /**
   * Packaged files not written because the recipient already had a different
   * version at that path, as `<skill folder>/<path>`. The never-overwrite rule
   * keeps their copy; this is how the caller tells them. An existing file
   * identical to the packaged one is not listed.
   */
  keptLocalFiles: string[];
}

/** An MCP server or plugin a shared skill names in its instructions. */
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
  /** Exact SKILL.md bytes, the same ones the share hashes. */
  rawSkill: string;
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  /** Tokens the author marked as not commands, echoed back by the analysis. */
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
