export interface SourceMetadata {
  type: string;
  sourceId: string;
  url: string;
  owner?: string;
  repo?: string;
}

export interface SkillLockEntry {
  sourceId: string;
  source: string;
  sourceType: 'github' | 'local' | 'url';
  sourceUrl: string;
  skillPath: string;
  skillFolderHash: string;
  installedAt: string;
  updatedAt: string;
}

export interface SkillLockFile {
  version: 1 | 2;
  skills: Record<string, SkillLockEntry>;
}

export interface SkillEditableFile {
  path: string;
  content?: string;
}

export interface SaveCustomSkillRequest {
  name: string;
  description: string;
  body: string;
  originalName?: string;
  extraMetadata?: Record<string, string>;
  preservedMetadata?: Record<string, unknown>;
  files?: SkillEditableFile[];
}

export interface SkillFilesResponse {
  files: string[];
  truncated: boolean;
  folder?: string;
}

export interface SkillFileContentResponse {
  content: string;
  truncated: boolean;
  binary: boolean;
}

export interface PublicShareSkillOrigin {
  externalId: string;
  contentHash: string;
  collection?: { externalId: string; contentHash: string };
}

export interface WriteRawSkillRequest {
  skillName: string;
  rawSkill: string;
  sourceRemoteId?: string;
  publicShare?: PublicShareSkillOrigin;
  inCollection?: boolean;
  replaceInstalled?: {
    skillName: string;
    expectedLocalContentHash: string;
    expectedSourceContentHash: string;
    expectedSourcePackageDigest?: string;
  };
}

export type SkillWriteFailureCode =
  | 'replacement-unsupported'
  | 'invalid-replacement'
  | 'review-required'
  | 'missing-copy'
  | 'local-conflict'
  | 'source-conflict'
  | 'recovery-required';

export interface WriteRawSkillResult {
  skillId: string;
  skillName: string;
  subscriptionWarning?: 'subscription-update-failed';
}

export type CloudCopyAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';
