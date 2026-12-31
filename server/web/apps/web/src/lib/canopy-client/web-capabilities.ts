import type { CanopyCapabilities } from '@canopy/app-core';

export const WEB_CAPABILITIES: CanopyCapabilities = {
  localExecution: false,
  terminalPty: false,
  terminalHistoryRefresh: false,
  fileSystemAccess: 'read',
  voice: false,
  settingsScope: 'api-keys-only',
  pipelines: 'execute',
  routing: 'url',
  overviewNotifications: false,
  chatVisuals: false,
  imageClipboard: true,
  nativeWorktreeOpen: false,
  taskSummary: true,
  marketplaceOwnedAutomationShares: false,
  marketplaceOwnedShares: true,
  marketplaceSharedCollectionEdit: false,
  customSkillEdit: false,
  panelLayoutControls: false,
  itemGrouping: false,
  workspaceCreation: 'remote-clone',
  workspaceReordering: true,
  worktreeReordering: true,
  workspaceSettings: 'full',
  workspaceRemoval: 'delete',
  worktreeRemoval: 'archive',
  worktreeCreation: true,
  worktreeBranching: true,
  worktreeMetadata: true,
  skillSuggestions: false,
  installUpdateEmails: true,
  artifactShareEmails: true,
  desktopDownload: true,
  chatWorkflows: { planMode: true, independentFork: true },
};

export const WEB_INLINE_CHECKOUT_CAPABILITIES: Pick<
  CanopyCapabilities,
  'inlineCheckout'
> = { inlineCheckout: true };
