import type { PublicShareVersion } from '../sharing';
import type { SkillShareScope } from './index';

export type SharedSkillAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';

export interface SharedSkillCreateFields {
  readonly rawSkill: string;
  readonly shareScope?: SkillShareScope;
  readonly teamId?: string;
  readonly organizationId?: string;
  readonly capabilityPackage?: unknown;
  readonly committedPackageUploadId?: string;
  readonly expectedAudience?: SharedSkillAudience;
}

export interface SharedSkillUpdateFields extends SharedSkillCreateFields {
  readonly preservePackage?: boolean;
  readonly expectedContentHash?: string;
  readonly revokePublicShare?: PublicShareVersion;
  readonly expectedCurrentPackageDigest?: string | null;
}

export interface SharedSkillCreateBody {
  rawSkill: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: unknown;
  committedPackageUploadId?: string;
  expectedAudience?: SharedSkillAudience;
}

export interface SharedSkillUpdateBody {
  rawSkill: string;
  preservePackage?: true;
  expectedContentHash?: string;
  shareScope?: SkillShareScope;
  teamId?: string;
  organizationId?: string;
  capabilityPackage?: unknown;
  committedPackageUploadId?: string;
  revokePublicShare?: PublicShareVersion;
  expectedAudience?: SharedSkillAudience;
  expectedCurrentPackageDigest?: string | null;
}

export function sharedSkillCreateBody(
  fields: SharedSkillCreateFields,
): SharedSkillCreateBody {
  const body: SharedSkillCreateBody = { rawSkill: fields.rawSkill };
  if (fields.shareScope !== undefined) body.shareScope = fields.shareScope;
  if (fields.shareScope === 'team' && fields.teamId)
    body.teamId = fields.teamId;
  if (fields.shareScope === 'organization' && fields.organizationId)
    body.organizationId = fields.organizationId;
  if (fields.capabilityPackage)
    body.capabilityPackage = fields.capabilityPackage;
  if (fields.committedPackageUploadId)
    body.committedPackageUploadId = fields.committedPackageUploadId;
  if (fields.expectedAudience) body.expectedAudience = fields.expectedAudience;
  return body;
}

export function sharedSkillUpdateBody(
  fields: SharedSkillUpdateFields,
): SharedSkillUpdateBody {
  const body: SharedSkillUpdateBody = { rawSkill: fields.rawSkill };
  if (fields.preservePackage) body.preservePackage = true;
  if (fields.expectedContentHash)
    body.expectedContentHash = fields.expectedContentHash;
  if (fields.shareScope) body.shareScope = fields.shareScope;
  if (fields.shareScope === 'team' && fields.teamId)
    body.teamId = fields.teamId;
  if (fields.shareScope === 'organization' && fields.organizationId)
    body.organizationId = fields.organizationId;
  if (fields.capabilityPackage)
    body.capabilityPackage = fields.capabilityPackage;
  if (fields.committedPackageUploadId)
    body.committedPackageUploadId = fields.committedPackageUploadId;
  if (fields.revokePublicShare)
    body.revokePublicShare = fields.revokePublicShare;
  if (fields.expectedAudience) body.expectedAudience = fields.expectedAudience;
  if (fields.expectedCurrentPackageDigest !== undefined)
    body.expectedCurrentPackageDigest = fields.expectedCurrentPackageDigest;
  return body;
}
