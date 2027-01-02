import { MARKETPLACE_PUBLIC_SHARE_PREFIXES } from '../marketplace';
import type { ResourceOwner } from '../resource-owner';
import type { WorkspaceContext } from '../workspace-context';
import type { PublicShareVersion, ShareRemoteMetadata } from '../sharing';
import type { HarnessCompatibility } from '../plugins/harness-compatibility';

import type { ShareablePluginSource } from '../plugins';
import type {
  PipelineDistributionMode,
  PipelinePackageRef,
  PipelinePackageSummary,
} from '../pipelines/package';

export const BUILT_IN_SKILL_SOURCE_ID = 'builtin:app';

export const CUSTOM_SKILL_SOURCE_ID = 'custom:app';

const INSTALLED_SOURCE_PREFIXES: readonly string[] = [
  'github:',
  'url:',
  'local:',
];

export function isInstalledSkillSourceId(sourceId: string): boolean {
  return (
    INSTALLED_SOURCE_PREFIXES.some((prefix) => sourceId.startsWith(prefix)) &&
    !sourceId.includes('/')
  );
}

export const SKILL_SHARE_SCOPES = ['private', 'team', 'organization'] as const;

export type SkillShareScope = (typeof SKILL_SHARE_SCOPES)[number];

export const SHARED_SKILL_API_VERSION = 1;

export const MAX_SHARED_SKILL_BYTES = 1024 * 1024;

export const SKILL_SHARE_PATH_PREFIX = MARKETPLACE_PUBLIC_SHARE_PREFIXES.skill;

export const LEGACY_SKILL_SHARE_PATH_PREFIX = '/s/skills';

export function skillSharePath(skillExternalId: string): string {
  return `${SKILL_SHARE_PATH_PREFIX}/${skillExternalId}`;
}

export type SkillShareOwner = ResourceOwner;

export interface SkillShareActor {
  id: string;
  name: string | null;
  email: string | null;
}

export interface SharedSkillPublicShareInfo {
  externalId: string;
  pinnedContentHash: string;
  upToDate: boolean;
  sharePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedSkillSavedFromInfo {
  id: string;
  name: string | null;
  createdByName: string | null;
}

export interface SharedSkillSummary {
  harnessCompatibility?: HarnessCompatibility;
  id: string;
  name: string;
  description: string;
  contentHash: string;
  shareScope: SkillShareScope;
  owner: SkillShareOwner;
  createdBy: SkillShareActor;
  createdAt: string;
  updatedAt: string;
  canUpdate: boolean;
  canDelete: boolean;
  publicShare: SharedSkillPublicShareInfo | null;
  savedFrom?: SharedSkillSavedFromInfo | null;
}

export interface SharedSkillDetail extends SharedSkillSummary {
  rawSkill: string;
  distributionMode?: PipelineDistributionMode;
  package?: PipelinePackageSummary;
}

export interface ListSharedSkillsRequest {
  serverId: string;
  limit?: number;
  cursor?: string;
  query?: string;
  createdBy?: 'me' | 'anyone';
}

export interface ListSharedSkillsResponse {
  skills: SharedSkillSummary[];
  nextCursor?: string;
}

export interface CreateSharedSkillRequest {
  serverId: string;
  rawSkill: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: PipelinePackageRef;
  committedPackageUploadId?: string;
}

export interface UpdateSharedSkillRequest {
  serverId: string;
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
  expectedAudience?: 'private' | 'public_link' | 'team' | 'organization';
  expectedCurrentPackageDigest?: string | null;
}

export interface DeleteSharedSkillRequest {
  serverId: string;
  skillId: string;
}

export interface PublishSharedSkillPublicShareRequest {
  serverId: string;
  skillId: string;
}

export interface RevokeSharedSkillPublicShareRequest {
  serverId: string;
  skillId: string;
}

export interface PublishSharedSkillPublicShareResponse {
  publicShare: SharedSkillPublicShareInfo;
}

export type SkillRiskLevel =
  | 'safe'
  | 'low'
  | 'medium'
  | 'high'
  | 'critical'
  | 'unknown';

export interface SkillRiskInfo {
  level: SkillRiskLevel;
  socketAlerts: number | null;
}

export interface AvailableSkill {
  name: string;
  description: string;
  sourcePath: string;
}

export interface InstalledSkillInfo {
  harnessCompatibility?: HarnessCompatibility;
  name: string;
  sourceId: string;
  description: string;
  source: string;
  installedAt: string;
  updatedAt: string;
  updateAvailable: boolean;
  builtIn?: boolean;
  custom?: boolean;
  shareableSource?: ShareablePluginSource;
  remote?: ShareRemoteMetadata;
  installedFromShare?: SharedSkillInstallOrigin;
}

export interface SharedSkillInstallOrigin {
  remoteId: string;
  packageDigest?: string;
  replacementPending?: boolean;
  shareScope?: SkillShareScope;
  ownerContext?: WorkspaceContext;
  contentHash?: string;
  authorizedAt?: string;
  sharedByName?: string;
  ownerName?: string;
  teamName?: string;
}

export interface SkillContentResponse {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface FetchAvailableSkillsResponse {
  source: string;
  skills: AvailableSkill[];
  riskInfo: Record<string, SkillRiskInfo>;
  hasMarketplace: boolean;
}

export type SkillUpdateProgressStatus = 'running' | 'complete' | 'error';

export interface SkillUpdateProgress {
  operation: 'check-updates';
  status: SkillUpdateProgressStatus;
  message: string;
  updateMap?: Record<string, boolean>;
}

export {
  MAX_CUSTOM_SKILL_NAME_LENGTH,
  MAX_SKILL_FILE_PATH_DEPTH,
  MAX_SKILL_FILE_PATH_LENGTH,
  MAX_SKILL_FILE_PATH_SEGMENT_LENGTH,
  getCustomSkillNameValidationError,
  getSkillFilePathValidationError,
} from './skill-name';

export {
  sharedSkillCreateBody,
  sharedSkillUpdateBody,
  type SharedSkillAudience,
  type SharedSkillCreateBody,
  type SharedSkillCreateFields,
  type SharedSkillUpdateBody,
  type SharedSkillUpdateFields,
} from './share-body';

export {
  extractSkillDependencies,
  parseStoredSkillDependencies,
  skillDependenciesToEnvironmentRequirements,
  type SkillDependency,
  type SkillDependencyExtractionOptions,
  type SkillDependencyKind,
} from './dependencies';

export {
  SHARED_SKILL_SECRET_DETECTED_CODE,
  DEFINITION_CREDENTIAL_RULE,
  escapeDecodedCopy,
  findPackageEntryCredential,
  findPackageFileCredentialRule,
  findSharedMemberFileCredentialRule,
  packageDefinitionDocumentEntry,
  type PackageEntryCredentialFinding,
  type PackageEntryCredentialRule,
  type SecretRuleId,
  findPackageTextCredentialRule,
  scanSharedSkillForSecrets,
  sharedSkillSecretMessage,
  sharedSkillSecretRuleLabel,
  templateInstallSkillSecretMessage,
  collectionSkillSecretMessage,
  packagedSkillSecretMessage,
  pluginSecretMessage,
  packageFileNameSecretMessage,
  packageFileSecretMessage,
  packageFileUncheckedMessage,
  type PackageFileOwner,
  type SharedSkillFile,
  type SharedSkillSecretFinding,
} from './secret-scan';
