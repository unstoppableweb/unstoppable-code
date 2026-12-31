import { join } from 'node:path';
import { codeGraphRepoShadowKey } from '@canopy/code-graph/host/base-seed';
import { getRepoShadowsRootDir } from './paths';

export function getRepoShadowDir(repoRoot: string): string {
  return join(getRepoShadowsRootDir(), codeGraphRepoShadowKey(repoRoot));
}
