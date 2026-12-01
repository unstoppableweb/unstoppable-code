// ---------------------------------------------------------------------------
// How the Repository settings tab words a repository project (REG-3021).
//
// Pure and browser-safe: fixed copy, the labels of the stored states, and the
// table that says which stored failures the user can repair from the tab.
// Nothing here reads a response: every sentence is local, so provider text, a
// token or a manifest's contents can never reach the screen through it.
//
// READY means the project template is configured, and the tab says only that
// setup finished. It makes no claim about chats: a repository project's chats
// run in worktrees (REG-3022), which New task creates behind their own gates,
// and the New task notice words a project whose setup is not READY.
// ---------------------------------------------------------------------------

import type {
  CloudRepositoryFailureCode,
  CloudRepositoryWarningDto,
  GitHubRepositoryVisibility,
  RepositoryProvisioningState,
} from '@/lib/cloud/cloud-repository-contracts';
import { cloudRepositoryFailureCopy } from '@/lib/cloud/cloud-repository-errors';

export const CLOUD_WORKSPACE_REPOSITORY_COPY = {
  tabLabel: 'Repository',
  repository: 'Repository',
  defaultBranch: 'Default branch',
  visibility: 'Visibility',
  account: 'GitHub account',
  setup: 'Setup',
  /** The fixed notice while Cloud Git is off for this account. */
  unavailable: cloudRepositoryFailureCopy('cloud-repository-disabled'),
  /** While the stored setup of a project is read for the first time. */
  checkingSetup: "Checking this project's setup…",
  /** The stored repository could not be read and Cloud Git is off. */
  unreadable: "Couldn't read this project's repository details.",
  /** A combined (Add repository) project's tab: its repositories, in order. */
  combinedTitle: 'Combined repositories',
  combinedTemporary:
    'This temporary project was made by adding repositories to a worktree. It stays while it holds work.',
  combinedPermanent:
    'This project combines repositories from several projects.',
  combinedSettingsUnavailable:
    'Repository setup for combined projects is read from each repository and can’t be changed here yet.',
  skippedScripts: 'Skipped scripts',
  /** Heading of a warning about a file to change (the root `.gitignore`). */
  filesToUpdate: 'Files to update',
  /** Heading of a multi-repo project's canopy.json children (REG-3023). */
  linkedRepositories: 'Linked repositories',
  /** Where a linked repository is checked out in each worktree. */
  folder: 'Folder',
  setupDetails: 'Setup details',
  configurationFile: 'Configuration file',
  configurationFound: 'Found',
  configurationAbsent: 'Not in the repository',
  commit: 'Commit',
  template: 'Project template',
  lastChecked: 'Last checked with GitHub',
  /** Above the controls that leave for GitHub, while other tabs have edits. */
  unsavedChanges:
    'You have unsaved changes. Save them first, because GitHub opens in this window.',
  /** Names the group of GitHub controls the failed setup needs. */
  recovery: 'GitHub access',
} as const;

const VISIBILITY_LABEL: Readonly<Record<GitHubRepositoryVisibility, string>> = {
  public: 'Public',
  private: 'Private',
  internal: 'Internal',
};

/** GitHub may not report a visibility; the tab then says it is not available. */
export function repositoryVisibilityLabel(
  visibility: GitHubRepositoryVisibility | null,
): string {
  return visibility === null ? 'Not available' : VISIBILITY_LABEL[visibility];
}

const SETUP_LABEL: Readonly<Record<RepositoryProvisioningState, string>> = {
  PENDING: 'In progress',
  READY: 'Finished',
  FAILED: 'Failed',
};

export function repositorySetupLabel(
  state: RepositoryProvisioningState,
): string {
  return SETUP_LABEL[state];
}

/**
 * Whether the project template is configured: only READY says so, and it
 * names the frozen revision (REG-3022 and REG-3023 consume that layout).
 */
export function repositoryTemplateLabel(
  state: RepositoryProvisioningState,
  templateRevision: number,
): string {
  return state === 'READY'
    ? `Configured (revision ${templateRevision})`
    : 'Not configured yet';
}

/** What a multi-repo project's setup outcome says it includes (REG-3023). */
export function linkedRepositoriesSummary(count: number): string {
  return `Includes ${count} linked ${count === 1 ? 'repository' : 'repositories'}.`;
}

/** The explanation of one skipped script; its name is shown beside it. */
export function repositoryWarningMessage(
  warning: CloudRepositoryWarningDto,
): string {
  switch (warning.code) {
    case 'interactive-script-skipped':
      return 'Needs interactive input, so cloud projects skip it.';
    case 'script-not-scheduled':
      return 'This script does not run for this cloud project.';
    case 'root-gitignore-missing-repos':
      return "Doesn't ignore repos/, where linked repositories are checked out.";
  }
}

/**
 * What the user can repair from the tab for a stored failure.
 *
 * - `connection`: GitHub itself needs attention (not connected, signed out,
 *   app missing, setup still finishing). The Connect step says which, and
 *   offers its action.
 * - `access`: GitHub is fine but the app or the user cannot reach this
 *   repository. The Connect step, plus Manage access on GitHub.
 *
 * `label` names the action for the Cloud Git off view, which shows the control
 * disabled; with Cloud Git on, the Connect step words its own actions from
 * the live state.
 */
export interface RepositoryRecovery {
  readonly kind: 'connection' | 'access';
  readonly label: string;
}

const CONNECT: RepositoryRecovery = {
  kind: 'connection',
  label: 'Connect GitHub',
};
const RECONNECT: RepositoryRecovery = {
  kind: 'connection',
  label: 'Reconnect GitHub',
};
const INSTALL: RepositoryRecovery = {
  kind: 'connection',
  label: 'Install GitHub app',
};
const CHECK: RepositoryRecovery = { kind: 'connection', label: 'Check again' };
const MANAGE: RepositoryRecovery = {
  kind: 'access',
  label: 'Manage access on GitHub',
};

// A rate limit and an outage are absent on purpose: they are transient, and
// Retry setup alone is the way out.
const RECOVERY: Readonly<
  Partial<Record<CloudRepositoryFailureCode, RepositoryRecovery>>
> = {
  'github-cloud-disconnected': CONNECT,
  'github-cloud-needs-reauth': RECONNECT,
  'github-cloud-state-invalid': RECONNECT,
  'github-cloud-needs-install': INSTALL,
  'github-cloud-installation-not-visible': INSTALL,
  'github-cloud-adoption-pending': CHECK,
  'github-cloud-operation-superseded': CHECK,
  'cloud-repository-not-installed': MANAGE,
  'cloud-repository-forbidden': MANAGE,
};

export function repositoryRecoveryFor(
  code: CloudRepositoryFailureCode | null,
): RepositoryRecovery | null {
  return code === null ? null : (RECOVERY[code] ?? null);
}
