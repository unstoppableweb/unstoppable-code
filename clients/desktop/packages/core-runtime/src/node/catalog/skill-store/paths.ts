import { join } from 'node:path';
import { getSkillSourceDirectoryName } from '../skill-source-directory';
import { BRAND, getDataDir, hostPlatform } from './host';
import {
  BUILT_IN_SKILL_SOURCE_ID,
  CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/skills';

export const BUILTIN_SOURCE_ID = BUILT_IN_SKILL_SOURCE_ID;
export const CUSTOM_SOURCE_ID = CUSTOM_SKILL_SOURCE_ID;

export function isBuiltinSourceId(sourceId: string): boolean {
  return (
    sourceId === BUILTIN_SOURCE_ID ||
    sourceId === 'builtin' ||
    sourceId === 'builtin/app' ||
    sourceId === `builtin:${BRAND.internalName}` ||
    sourceId === `builtin/${BRAND.internalName}`
  );
}

export function isCustomSourceId(sourceId: string): boolean {
  return sourceId === CUSTOM_SOURCE_ID;
}

export function getSkillsRootDir(): string {
  return join(getDataDir(), 'skills');
}

export function deriveSourceId(sourceType: string, source: string): string {
  const prefix = `${sourceType}:`;
  if (sourceType === 'github') {
    return `${prefix}${source.replace(/\//g, ':')}`;
  }
  const escaped = source.replace(/[/\\]/g, '_');
  const truncated =
    escaped.length > 100 ? escaped.slice(escaped.length - 100) : escaped;
  return `${prefix}${truncated}`;
}

export function getSourceDirectoryName(
  sourceId: string,
  platform: NodeJS.Platform | null = hostPlatform(),
): string {
  return getSkillSourceDirectoryName(sourceId, platform);
}

export function getSourceDir(
  sourceId: string,
  platform: NodeJS.Platform | null = hostPlatform(),
): string {
  return join(getSkillsRootDir(), getSourceDirectoryName(sourceId, platform));
}

export function getSourceMetadataPath(sourceId: string): string {
  return join(getSourceDir(sourceId), 'source.json');
}

export function getSkillDir(sourceId: string, skillName: string): string {
  return join(getSourceDir(sourceId), skillName);
}

export function getSkillsLockFilePath(): string {
  return join(getSkillsRootDir(), 'skills-lock.json');
}
