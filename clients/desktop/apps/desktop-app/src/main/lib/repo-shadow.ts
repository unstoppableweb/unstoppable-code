import { join } from 'node:path';
import { repoShadowKey } from '@canopy/core-runtime/node/git';
import { getRepoShadowsRootDir } from './paths';

export function getRepoShadowDir(repoRoot: string): string {
  return join(getRepoShadowsRootDir(), repoShadowKey(repoRoot));
}
