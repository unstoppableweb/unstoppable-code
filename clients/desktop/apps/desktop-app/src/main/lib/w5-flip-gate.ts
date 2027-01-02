import { isW5DaemonHostingRequired } from '@canopy/core-runtime/node/w5/storage-binding';

export const W5_FLIP_NAMESPACES = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
] as const;

export function isW5DaemonFlipCompiled(): boolean {
  return isW5DaemonHostingRequired();
}
