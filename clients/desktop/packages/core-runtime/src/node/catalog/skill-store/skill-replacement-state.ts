import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { SKILL_REPLACEMENT_JOURNAL } from '../skill-source-directory';
import { getSkillDir, CUSTOM_SOURCE_ID } from './paths';

export async function hasPendingSkillReplacement(
  skillName: string,
): Promise<boolean> {
  try {
    await lstat(
      join(getSkillDir(CUSTOM_SOURCE_ID, skillName), SKILL_REPLACEMENT_JOURNAL),
    );
    return true;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return false;
    throw error;
  }
}
