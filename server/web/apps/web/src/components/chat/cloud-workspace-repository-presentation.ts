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
  unavailable: cloudRepositoryFailureCopy('cloud-repository-disabled'),
  checkingSetup: "Checking this project's setup…",
  unreadable: "Couldn't read this project's repository details.",
  combinedTitle: 'Combined repositories',
  combinedTemporary:
    'This temporary project was made by adding repositories to a worktree. It stays while it holds work.',
  combinedPermanent:
    'This project combines repositories from several projects.',
  combinedSettingsUnavailable:
    'Repository setup for combined projects is read from each repository and can’t be changed here yet.',
  skippedScripts: 'Skipped scripts',
  filesToUpdate: 'Files to update',
  linkedRepositories: 'Linked repositories',
  folder: 'Folder',
  setupDetails: 'Setup details',
  configurationFile: 'Configuration file',
  configurationFound: 'Found',
  configurationAbsent: 'Not in the repository',
  commit: 'Commit',
  template: 'Project template',
  lastChecked: 'Last checked with GitHub',
  unsavedChanges:
    'You have unsaved changes. Save them first, because GitHub opens in this window.',
  recovery: 'GitHub access',
} as const;

const VISIBILITY_LABEL: Readonly<Record<GitHubRepositoryVisibility, string>> = {
  public: 'Public',
  private: 'Private',
  internal: 'Internal',
};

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

export function repositoryTemplateLabel(
  state: RepositoryProvisioningState,
  templateRevision: number,
): string {
  return state === 'READY'
    ? `Configured (revision ${templateRevision})`
    : 'Not configured yet';
}

export function linkedRepositoriesSummary(count: number): string {
  return `Includes ${count} linked ${count === 1 ? 'repository' : 'repositories'}.`;
}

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
