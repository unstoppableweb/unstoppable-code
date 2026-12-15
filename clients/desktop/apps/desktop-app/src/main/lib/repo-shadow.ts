import { join } from 'node:path';
import { codeGraphRepoShadowKey } from '@canopy/code-graph/host/base-seed';
import { getRepoShadowsRootDir } from './paths';

/**
 * `<data>/repo-shadows/<key>` for a canonical repository root. A pure path
 * helper: core-daemon is the only writer of repository shadows (CAN-9912),
 * so nothing in Electron main creates, refreshes or removes one.
 */
export function getRepoShadowDir(repoRoot: string): string {
  return join(getRepoShadowsRootDir(), codeGraphRepoShadowKey(repoRoot));
}
