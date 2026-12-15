/**
 * The `<data>/skills` store shapes the write core reads and writes. They match
 * `@canopy/desktop-shared/types/skills` field for field, so values pass both
 * ways; desktop-shared re-exporting these is owed (DEBT, CAN-10017 B' PR2).
 */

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
  /** Relative path in repo where SKILL.md was found */
  skillPath: string;
  /** GitHub tree SHA at time of install */
  skillFolderHash: string;
  installedAt: string;
  updatedAt: string;
}

export interface SkillLockFile {
  version: 1 | 2;
  skills: Record<string, SkillLockEntry>;
}

/**
 * One supporting file of a multi-file skill, addressed by its POSIX-style
 * path relative to the skill directory (e.g. `references/api.md`).
 */
export interface SkillEditableFile {
  path: string;
  /**
   * File content to write. When omitted the existing file at `path` is kept
   * as-is (used for binary/oversized files the editor cannot round-trip).
   */
  content?: string;
}

export interface SaveCustomSkillRequest {
  /** Sanitized identifier (kebab-case). Used as directory name. */
  name: string;
  /** One-line skill description for the frontmatter and skill list. */
  description: string;
  /** Markdown body (what follows the frontmatter block). */
  body: string;
  /** If provided and different from `name`, the existing directory is renamed. */
  originalName?: string;
  /**
   * Additional frontmatter key/value pairs to emit alongside name+description.
   * Keys must be non-empty and contain no whitespace; reserved keys
   * (`name`, `description`) are ignored. Empty values are dropped.
   */
  extraMetadata?: Record<string, string>;
  /**
   * Original JSON-safe YAML values retained by the custom-skill editor for
   * metadata rows the user did not change. This keeps booleans, numbers,
   * arrays, and nested objects typed across the renderer/main IPC boundary.
   */
  preservedMetadata?: Record<string, unknown>;
  /**
   * Full desired set of supporting files beside SKILL.md. When present the
   * skill directory is synced to exactly this set: listed files are written
   * and any other existing files (except SKILL.md) are deleted. When absent
   * (legacy callers, share/import flows) supporting files are left untouched.
   */
  files?: SkillEditableFile[];
}

export interface SkillFilesResponse {
  /**
   * POSIX-style paths relative to the skill directory. `SKILL.md` is always
   * first when present; the rest are sorted alphabetically.
   */
  files: string[];
  /**
   * True when traversal stopped at a safety limit and `files` is therefore
   * only a preview, not an authoritative snapshot for destructive syncing.
   */
  truncated: boolean;
}

export interface SkillFileContentResponse {
  /** UTF-8 file content. Empty when `binary` is true. */
  content: string;
  /** True when the file exceeded the read limit and was cut off. */
  truncated: boolean;
  /** True when the file looks binary and content was not returned. */
  binary: boolean;
}

/**
 * The public share a Marketplace or share-link import came from. A public
 * share has no owning team or organization, so with resource-context
 * enforcement on, main re-reads the share by this id to verify the origin
 * itself and refuses to install when its content no longer matches the hash
 * the recipient reviewed.
 */
export interface PublicShareSkillOrigin {
  externalId: string;
  contentHash: string;
  /**
   * Set for a custom skill pinned inside a Public collection. Such a skill has
   * no standalone share, so main re-reads this collection snapshot and takes
   * the skill's bytes from it; `externalId` is then the pinned skill's id.
   */
  collection?: { externalId: string; contentHash: string };
}

export interface WriteRawSkillRequest {
  /**
   * Requested local name. With resource-context enforcement on and a
   * `sourceRemoteId` or `publicShare` present, main resolves the name itself
   * from the source it re-reads, and the returned `skillName` is the one to
   * use; this value is then advisory.
   */
  skillName: string;
  rawSkill: string;
  /** Owned (team, organization, or private) skill the bytes were read from. */
  sourceRemoteId?: string;
  /** Public share the bytes were read from; ignored when `sourceRemoteId` is set. */
  publicShare?: PublicShareSkillOrigin;
  /**
   * The skill is a member of a team or organization collection being
   * imported. Its update emails come through the collection's subscription,
   * so the skill registers none of its own.
   */
  inCollection?: boolean;
  /** Explicit, reviewed replacement of one scoped, receipted custom copy. */
  replaceInstalled?: {
    skillName: string;
    /** Required SHA-256 of the exact local bytes reviewed, including local edits. */
    expectedLocalContentHash: string;
    /** Required SHA-256 of the authorized source bytes reviewed. */
    expectedSourceContentHash: string;
    /** Exact reviewed package digest. Omission means the source has NO package. */
    expectedSourcePackageDigest?: string;
  };
}

/** Stable reasons carried in rejected IPC error messages as `(reason)`. */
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
  /** Bytes and receipt committed; retry subscription bookkeeping without reinstalling. */
  subscriptionWarning?: 'subscription-update-failed';
}

/**
 * Who already sees the cloud copy an "Add to cloud" updates: a skill linked
 * to a copy this account shares keeps that copy's audience (CAN-6176).
 * `public_link` is a private copy with a public link.
 */
export type CloudCopyAudience =
  | 'private'
  | 'public_link'
  | 'team'
  | 'organization';
