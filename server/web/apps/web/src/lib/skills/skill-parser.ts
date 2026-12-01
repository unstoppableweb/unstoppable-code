import { createHash } from 'crypto';
import yaml from 'js-yaml';
import { MAX_SHARED_SKILL_BYTES } from '@canopy/protocol/skills';

export interface ParsedSharedSkill {
  name: string;
  description: string;
  rawSkill: string;
  contentHash: string;
  /** Frontmatter `user-invocable` flag; see {@link isRawSkillUserInvocable}. */
  userInvocable: boolean;
}

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillParseError';
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function parseSkillFrontmatter(
  rawSkill: string,
): Record<string, unknown> | null {
  const match = rawSkill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return null;
  }

  try {
    const parsed = yaml.load(match[1] ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function findFirstHeading(rawSkill: string): string | null {
  for (const line of rawSkill.split(/\r?\n/)) {
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

function readOptionalString(
  frontmatter: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = frontmatter?.[key];
  return typeof value === 'string' ? value : null;
}

export function hashRawSkill(rawSkill: string): string {
  return createHash('sha256').update(rawSkill).digest('hex');
}

/**
 * Whether a SKILL.md document may be invoked directly by the user (slash
 * invocation). Anything but an explicit frontmatter `user-invocable: false`
 * is invocable — the flag is an opt-out. Persisted on skill rows at write
 * time (REG-2832) so menu-building paths never re-parse raw documents.
 */
export function isRawSkillUserInvocable(rawSkill: string): boolean {
  return parseSkillFrontmatter(rawSkill)?.['user-invocable'] !== false;
}

export function parseSharedSkill(rawSkill: string): ParsedSharedSkill {
  if (!rawSkill.trim()) {
    throw new SkillParseError('Skill content cannot be empty');
  }

  if (byteLength(rawSkill) > MAX_SHARED_SKILL_BYTES) {
    throw new SkillParseError('Skill content must be at most 1 MiB');
  }

  const frontmatter = parseSkillFrontmatter(rawSkill);
  const frontmatterName = readOptionalString(frontmatter, 'name')?.trim();
  const headingName = findFirstHeading(rawSkill);
  const name = (frontmatterName || headingName || '').trim();

  if (!name) {
    throw new SkillParseError('Skill name is required');
  }

  if (name.length > 128) {
    throw new SkillParseError('Skill name must be at most 128 characters');
  }

  const description =
    readOptionalString(frontmatter, 'description')?.trim() ?? '';

  return {
    name,
    description,
    rawSkill,
    contentHash: hashRawSkill(rawSkill),
    userInvocable: frontmatter?.['user-invocable'] !== false,
  };
}
