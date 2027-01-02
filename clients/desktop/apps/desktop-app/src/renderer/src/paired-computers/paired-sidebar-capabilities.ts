import type { CanopyCapabilities } from '@canopy/app-core';

export function pairedSidebarRowCapabilities(
  base: CanopyCapabilities,
  { organize = false }: { readonly organize?: boolean } = {},
): CanopyCapabilities {
  const cache = organize
    ? organizingCapabilitiesByBase
    : pairedCapabilitiesByBase;
  const cached = cache.get(base);
  if (cached) return cached;
  const derived = derivePairedSidebarRowCapabilities(base, organize);
  cache.set(base, derived);
  return derived;
}

const pairedCapabilitiesByBase = new WeakMap<
  CanopyCapabilities,
  CanopyCapabilities
>();
const organizingCapabilitiesByBase = new WeakMap<
  CanopyCapabilities,
  CanopyCapabilities
>();

function derivePairedSidebarRowCapabilities(
  base: CanopyCapabilities,
  organize: boolean,
): CanopyCapabilities {
  const {
    worktreeRetention: _retention,
    workspaceRetention: _workspaceRetention,
    ...host
  } = base;
  void _retention;
  void _workspaceRetention;
  return {
    ...host,
    localExecution: false,
    terminalPty: false,
    fileSystemAccess: 'none',
    pipelines: 'read-only',
    scriptActions: false,
    nativeWorktreeOpen: false,
    workspaceCreation: false,
    workspaceReordering: false,
    workspaceMoveToOrganization: false,
    workspaceSettings: false,
    workspaceRemoval: false,
    workspaceArchiveRetention: false,
    itemGrouping: false,
    worktreeReordering: false,
    worktreePinning: organize,
    worktreeRemoval: false,
    projectDeletionDiscard: false,
    worktreeDiscard: false,
    worktreeRecovery: false,
    worktreeBranching: false,
    worktreeBaseBranch: false,
    worktreeMetadata: false,
    worktreeSplitPr: false,
    worktreeBranchGrouping: false,
    worktreeRepositoryAttachment: false,
    worktreePrAgentHelpers: false,
    wholeWorktreeDiff: false,
    worktreeCreation: false,
  };
}
