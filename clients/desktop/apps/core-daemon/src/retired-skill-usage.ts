import { rm } from 'node:fs/promises';
import { join } from 'node:path';

export function removeRetiredSkillUsage(dataRoot: string): Promise<void> {
  return rm(join(dataRoot, 'skill-usage.json'), { force: true });
}
