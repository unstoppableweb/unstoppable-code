import type { PublicShareVersion } from '../sharing';
import type { SkillShareScope } from './index';

// CAN-10540: the JSON body of a shared skill's create (POST /skills) and
// update (PUT /skills/{id}). Desktop main's in-process client and the core's
// handlers both build it here, so the keys, their order and which ones are
// sent never drift between the two; the cloud hashes `rawSkill` verbatim.

/** Who the person agreed sees the copy (CAN-7037). */
export type SharedSkillAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';

/** The fields of a create, as main's request or the core's params carry them. */
export interface SharedSkillCreateFields {
  readonly rawSkill: string;
  readonly shareScope?: SkillShareScope;
  readonly teamId?: string;
  readonly organizationId?: string;
  /** A pipeline package ref, passed through as the caller holds it. */
  readonly capabilityPackage?: unknown;
  readonly committedPackageUploadId?: string;
  readonly expectedAudience?: SharedSkillAudience;
}

/** The fields of an update. */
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

/**
 * A create's body: the team or organization id only for that scope, and the
 * package ref beside the content, never inside it.
 */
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

/**
 * An update's body. `expectedCurrentPackageDigest` is sent whenever it is
 * given, null included (no package); every other optional field only when set.
 */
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
