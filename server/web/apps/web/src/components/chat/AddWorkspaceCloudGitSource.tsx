'use client';

// ---------------------------------------------------------------------------
// Add project offers GitHub, URL and Create new in its repository step
// (REG-3021). Organizations use their own GitHub installation (REG-3091).
//
// `useAddWorkspaceCloudGit` holds what the user chose and typed, restores it
// from this account's create draft after the GitHub round-trip, writes it back
// on every change, and decides what a submit would send. It never creates
// anything and never retries: the dialog submits `submission` through the
// host's `onCreate`, which owns the durable claim and the outcome (B2).
//
// The view is a pure view of the dialog's ONE GitHub for cloud controller
// (`GitHubCloudConnectionScope` mounts it for the dialog's lifetime). It shows
// the accounts the controller knows with their state in Settings' words, the
// shared Connect step for the chosen account (or, for URL, the owner the URL
// names), then the shared repository picker or the Create new fields.
//
// What makes an account usable differs by source. Picking and URL import need
// the account ACTIVE (adopted and freshly verified). Create new additionally
// needs all-repositories coverage, the user's own personal account or an
// organization, and the action-specific creation grant, which the capability
// route answers per installation; none of that ever blocks picking or URL.
// Only a single usable account is selected automatically.
// ---------------------------------------------------------------------------

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  ChoiceField,
  FormField,
  Button,
  ControlButton,
  ProjectRepositoryPicker,
  LoadingSpinner,
  Notice,
  NoticeButton,
  TextInput,
  Surface,
} from '@canopy/ui-shared/components';
import {
  GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH,
  type CloudRepositoryFailureCode,
  type CloudRepositorySourceInput,
} from '@/lib/cloud/cloud-repository-contracts';
import { CLOUD_REPOSITORY_ERROR_COPY } from '@/lib/cloud/cloud-repository-errors';
import {
  GITHUB_REPOSITORY_CREATION_CAPABILITY_PRESENTATION,
  type GitHubCloudConnectionDto,
  type GitHubCloudTargetDto,
  type GitHubRepositoryCreationCapabilityState,
} from '@/lib/github/cloud-connection-contracts';
import {
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_URL_MAX_LENGTH,
  isGitHubRepositoryName,
  parseGitHubRepositoryUrl,
  type GitHubRepositoryUrlParseResult,
} from '@/lib/github/repository-url';
import { GitHubCloudConnectStep } from '@/components/github-cloud/GitHubCloudConnectStep';
import {
  isGitHubCloudReady,
  type GitHubCloudSelectedAccount,
} from '@/components/github-cloud/github-cloud-readiness';
import {
  describeRepositoryListing,
  repositoryPickerRow,
  repositoryUnavailableReason,
} from '@/components/github-cloud/github-cloud-repository-pages';
import { GITHUB_CLOUD_TARGET_PRESENTATION } from '@/components/github-cloud/github-cloud-view-parts';
import type { GitHubCloudConnectionController } from '@/components/github-cloud/use-github-cloud-connection';
import {
  useGitHubCloudRepositories,
  useGitHubRepositoryCreationCapability,
  type GitHubCloudRepositories,
  type GitHubRepositoryCreationCapabilityCheck,
} from '@/components/github-cloud/use-github-cloud-repositories';
import type { AddProjectCloudGit, AddProjectSource } from './add-project-param';
import {
  readRepositoryCreateDraft,
  writeRepositoryCreateDraft,
  type RepositoryCreateDraftInputs,
} from './cloud-repository-create-draft';

/** What the cloud destination of Add project can create from. */
export type AddWorkspaceCloudSource = AddProjectSource;
export type AddWorkspaceRepositorySource = Exclude<
  AddWorkspaceCloudSource,
  'cowork'
>;

export function isAddWorkspaceRepositorySource(
  source: AddWorkspaceCloudSource,
): source is AddWorkspaceRepositorySource {
  return source !== 'cowork';
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export const ADD_WORKSPACE_SOURCE_COPY = {
  sourceGroup: 'Repository source',
  repositories: 'Repositories',
  url: 'URL',
  createNew: 'Create new',
  account: 'GitHub account',
  chooseAccount: 'Choose the account that owns the repository.',
  chooseCreateAccount: 'Choose where to create the repository.',
  repositoryUrl: 'Repository URL',
  repositoryUrlPlaceholder: 'https://github.com/owner/repo',
  repositoryName: 'Repository name',
  privateRepository: 'Private repository',
  description: 'Description (optional)',
  checkingCapability: 'Checking whether you can create repositories here…',
  checkAgain: 'Check again',
  manageAccess: 'Manage access on GitHub',
  addProject: 'Add project',
  adding: 'Adding…',
  createRepository: 'Create repository',
  creating: 'Creating…',
} as const;

/**
 * Why an organization's dialog offers no repository source (REG-3091): the
 * organization has no GitHub connection, or the member's connection does not
 * include the organization's installation.
 */
export const ADD_WORKSPACE_ORG_GITHUB_COPY = {
  notConnected: (organizationName: string): string =>
    `Connect GitHub for ${organizationName} first. An organization admin can do that in Organization settings.`,
  notInstalled: (organizationName: string): string =>
    `Your GitHub connection doesn't include ${organizationName}'s GitHub installation.`,
  install: 'Install GitHub app',
} as const;

/** Makes the GitHub side effect of Create new explicit before it happens. */
export function createNewSideEffectCopy(accountLogin: string | null): string {
  return accountLogin === null
    ? 'Creates the repository on GitHub, then adds it as a project.'
    : `Creates the repository on GitHub in ${accountLogin}, then adds it as a project.`;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * The accounts to choose from. A removed installation stays listed beside a
 * reinstall of the same account; only the reinstall is shown then.
 */
function choosableAccounts(
  connection: GitHubCloudConnectionDto | null,
): readonly GitHubCloudTargetDto[] {
  if (
    connection === null ||
    (connection.state !== 'ACTIVE' && connection.state !== 'NEEDS_INSTALL')
  ) {
    return [];
  }
  const { targets } = connection;
  return targets.filter(
    (target) =>
      target.state !== 'REMOVED' ||
      !targets.some(
        (other) =>
          other !== target &&
          other.state !== 'REMOVED' &&
          other.accountLogin.toLowerCase() ===
            target.accountLogin.toLowerCase(),
      ),
  );
}

/**
 * Why Create new cannot use an account, from what the connection already
 * says (the capability route has the final word, including the grant).
 */
function knownCreationBlocker(
  target: GitHubCloudTargetDto,
  githubLogin: string | null,
): GitHubRepositoryCreationCapabilityState | null {
  if (target.repositorySelection !== 'all') return 'NEEDS_INSTALL';
  if (
    target.accountType === 'User' &&
    (githubLogin === null ||
      target.accountLogin.toLowerCase() !== githubLogin.toLowerCase())
  ) {
    return 'OWNER_MISMATCH';
  }
  return null;
}

function usableFor(
  source: AddWorkspaceRepositorySource,
  target: GitHubCloudTargetDto,
  githubLogin: string | null,
): boolean {
  if (target.state !== 'ACTIVE') return false;
  return (
    source !== 'create-new' ||
    knownCreationBlocker(target, githubLogin) === null
  );
}

/** The one usable account, or null when there are none or several. */
function automaticAccount(
  source: AddWorkspaceRepositorySource,
  accounts: readonly GitHubCloudTargetDto[],
  githubLogin: string | null,
): string | null {
  const usable = accounts.filter((target) =>
    usableFor(source, target, githubLogin),
  );
  return usable.length === 1 ? usable[0].installationId : null;
}

/**
 * Changes whenever the connection's evidence (a fresh verification) or its
 * GitHub identity does. The listing and the capability start over with it.
 */
function connectionGeneration(
  connection: GitHubCloudConnectionDto | null,
): string {
  return `${connection?.githubLogin ?? ''}\u0000${connection?.verifiedAt ?? ''}`;
}

/**
 * Codes that say the connection itself changed under a request. The
 * controller is asked to check again once, so the Connect step can offer
 * Reconnect or Install instead of a dead end; a rate limit or an outage is
 * not one of them (checking again would only hit GitHub again).
 */
const CONNECTION_CHANGED_CODES: ReadonlySet<CloudRepositoryFailureCode> =
  new Set([
    'github-cloud-disconnected',
    'github-cloud-needs-reauth',
    'github-cloud-needs-install',
    'github-cloud-operation-superseded',
    'github-cloud-installation-not-visible',
    'github-cloud-adoption-pending',
  ]);

export function isGitHubCloudConnectionChangedCode(
  code: CloudRepositoryFailureCode | null,
): boolean {
  return code !== null && CONNECTION_CHANGED_CODES.has(code);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface AddWorkspaceRepositoryInputs {
  readonly projectName: string;
  /** The account explicitly chosen; null lets a single usable one stand. */
  readonly installationId: string | null;
  readonly url: string;
  readonly newRepoName: string;
  readonly newRepoPrivate: boolean;
  readonly newRepoDescription: string;
}

const EMPTY_INPUTS: AddWorkspaceRepositoryInputs = {
  projectName: '',
  installationId: null,
  url: '',
  newRepoName: '',
  // Private unless the user says otherwise.
  newRepoPrivate: true,
  newRepoDescription: '',
};

type ListedRepository = GitHubCloudRepositories['repositories'][number];

interface RepositorySelection {
  // A confirmed choice survives a different search, but only within this
  // account, installation and verified connection. Draft IDs must be checked
  // against the first loaded listing before becoming a selection.
  readonly scope: string;
  readonly row: ListedRepository;
}

/** What a submit sends: the project name and the repository source. */
export interface AddWorkspaceRepositorySubmission {
  readonly name: string;
  readonly repository: CloudRepositorySourceInput;
}

export interface UseAddWorkspaceCloudGitOptions {
  /** Present only with Cloud Git on (REG-3021 B1). */
  readonly cloudGit: AddProjectCloudGit | undefined;
  /** The dialog's one controller; null while there is none. */
  readonly controller: GitHubCloudConnectionController | null;
  /**
   * The selected organization (REG-3091); undefined is Personal. Only its
   * GitHub installation is offered, and `null` means it has none.
   */
  readonly organization:
    | { readonly name: string; readonly githubInstallationId: string | null }
    | undefined;
  /** The source changed; the GitHub round-trip should return to it. */
  readonly onSourceChange: (source: AddWorkspaceCloudSource) => void;
}

export interface AddWorkspaceCloudGit {
  /** The repository sources are offered: rollout on and a controller. */
  readonly offered: boolean;
  /**
   * In an organization, why its GitHub installation can't be used (REG-3091):
   * none is connected, or the member's connection doesn't include it. Null
   * otherwise; while set, nothing can be submitted.
   */
  readonly organizationNotice: AddWorkspaceOrgGitHubNotice | null;
  readonly source: AddWorkspaceCloudSource;
  /** Keep the last GitHub tab across a trip back to the action list. */
  readonly lastRepositorySource: AddWorkspaceRepositorySource;
  /** The chosen repository source while offered, else null (name only). */
  readonly repositorySource: AddWorkspaceRepositorySource | null;
  readonly selectSource: (
    source: AddWorkspaceCloudSource,
    url?: string,
  ) => void;
  readonly inputs: AddWorkspaceRepositoryInputs;
  /** The account in effect: the chosen one, else the single usable one. */
  readonly installationId: string | null;
  readonly accounts: readonly GitHubCloudTargetDto[];
  readonly selectAccount: (installationId: string) => void;
  readonly search: string;
  readonly setSearch: (value: string) => void;
  readonly selectedRepository: ListedRepository | undefined;
  readonly selectRepository: (providerRepoId: string) => void;
  readonly setProjectName: (name: string) => void;
  readonly setUrl: (value: string) => void;
  readonly setNewRepoName: (value: string) => void;
  readonly setNewRepoPrivate: (value: boolean) => void;
  readonly setNewRepoDescription: (value: string) => void;
  readonly parsedUrl: GitHubRepositoryUrlParseResult;
  /** The connection is ready for the account (or URL owner) in question. */
  readonly accountReady: boolean;
  readonly listing: GitHubCloudRepositories;
  readonly capability: GitHubRepositoryCreationCapabilityCheck;
  /** What a submit would send now, or null while the source is not ready. */
  readonly submission: AddWorkspaceRepositorySubmission | null;
  /**
   * After a Create new whose outcome is unknown: switch to GitHub (searching
   * for the name) or URL (the address it would have), a new request.
   */
  readonly recoverCreatedRepository: (source: 'github' | 'url') => void;
}

export interface AddWorkspaceOrgGitHubNotice {
  readonly kind: 'not-connected' | 'not-installed';
  readonly organizationName: string;
}

function organizationNoticeFor(
  organization: UseAddWorkspaceCloudGitOptions['organization'],
  connection: GitHubCloudConnectionDto | null,
): AddWorkspaceOrgGitHubNotice | null {
  if (organization === undefined) return null;
  const organizationName = organization.name;
  if (organization.githubInstallationId === null) {
    return { kind: 'not-connected', organizationName };
  }
  // Until the member is connected, the Connect step leads.
  const connected =
    connection !== null &&
    (connection.state === 'ACTIVE' || connection.state === 'NEEDS_INSTALL');
  return connected &&
    !choosableAccounts(connection).some(
      (target) => target.installationId === organization.githubInstallationId,
    )
    ? { kind: 'not-installed', organizationName }
    : null;
}

function draftInputs(
  inputs: AddWorkspaceRepositoryInputs,
  providerRepoId: string | null,
): RepositoryCreateDraftInputs {
  return {
    ...(inputs.projectName === '' ? {} : { projectName: inputs.projectName }),
    ...(inputs.installationId === null
      ? {}
      : { installationId: inputs.installationId }),
    ...(providerRepoId === null ? {} : { providerRepoId }),
    ...(inputs.url === '' ? {} : { url: inputs.url }),
    ...(inputs.newRepoName === '' ? {} : { newRepoName: inputs.newRepoName }),
    newRepoPrivate: inputs.newRepoPrivate,
    ...(inputs.newRepoDescription === ''
      ? {}
      : { newRepoDescription: inputs.newRepoDescription }),
  };
}

interface RestoredDraft {
  readonly source: AddWorkspaceCloudSource;
  readonly inputs: AddWorkspaceRepositoryInputs;
  readonly providerRepoId: string | null;
}

/**
 * The draft this dialog opens on: the stored one only when it was written for
 * the source the dialog opens on (the GitHub round-trip returns to it);
 * anything else starts clean, so an older draft never leaks into another
 * source.
 */
function restoreDraft(cloudGit: AddProjectCloudGit | undefined): RestoredDraft {
  const source = cloudGit?.initialSource ?? 'cowork';
  const fresh: RestoredDraft = {
    source,
    inputs: EMPTY_INPUTS,
    providerRepoId: null,
  };
  if (cloudGit === undefined || source === 'cowork') return fresh;
  const draft = readRepositoryCreateDraft(cloudGit.userId);
  if (draft === null || draft.source !== source) return fresh;
  const { inputs } = draft;
  return {
    source,
    inputs: {
      projectName: inputs.projectName ?? '',
      installationId: inputs.installationId ?? null,
      url: inputs.url ?? '',
      newRepoName: inputs.newRepoName ?? '',
      newRepoPrivate: inputs.newRepoPrivate ?? true,
      newRepoDescription: inputs.newRepoDescription ?? '',
    },
    providerRepoId: inputs.providerRepoId ?? null,
  };
}

function controllerIdle(
  controller: GitHubCloudConnectionController | null,
): boolean {
  return (
    controller !== null && controller.busy === null && !controller.checking
  );
}

function readyFor(
  controller: GitHubCloudConnectionController | null,
  selected: GitHubCloudSelectedAccount,
): boolean {
  return controller !== null && isGitHubCloudReady(controller, selected);
}

/** The account in effect: the chosen one, else the single usable one. */
function accountInEffect(
  repositorySource: AddWorkspaceRepositorySource | null,
  chosenId: string | null,
  accounts: readonly GitHubCloudTargetDto[],
  githubLogin: string | null,
): string | null {
  if (repositorySource === null || repositorySource === 'url') return null;
  const chosen = accounts.some((target) => target.installationId === chosenId)
    ? chosenId
    : null;
  return chosen ?? automaticAccount(repositorySource, accounts, githubLogin);
}

/** Whether the connection is ready for the account (or URL owner) in question. */
function accountReadyFor(
  repositorySource: AddWorkspaceRepositorySource | null,
  installationId: string | null,
  parsedUrl: GitHubRepositoryUrlParseResult,
  controller: GitHubCloudConnectionController | null,
): boolean {
  if (repositorySource === 'url') {
    return (
      parsedUrl.ok &&
      readyFor(controller, { selectedAccountLogin: parsedUrl.owner })
    );
  }
  return (
    repositorySource !== null &&
    installationId !== null &&
    readyFor(controller, { selectedInstallationId: installationId })
  );
}

/**
 * A request that met a changed connection asks the controller to check again,
 * once per account until a listing loads, so the Connect step can say what to
 * do. Keyed by the account it was asked for: checking again changes the
 * connection generation and so the listing, which must not loop back here.
 */
function useConnectionChangeCheck(
  controller: GitHubCloudConnectionController | null,
  failedCode: CloudRepositoryFailureCode | null,
  checkTarget: string,
  listing: GitHubCloudRepositories,
): void {
  const checkedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (listing.loaded) checkedForRef.current = null;
  }, [listing.listKey, listing.loaded]);
  useEffect(() => {
    if (
      controller === null ||
      !isGitHubCloudConnectionChangedCode(failedCode) ||
      checkedForRef.current === checkTarget
    ) {
      return;
    }
    checkedForRef.current = checkTarget;
    void controller.verify();
  }, [checkTarget, controller, failedCode]);
}

/** The first failure code among the listing and capability requests. */
function failedRequestCode(
  listing: GitHubCloudRepositories,
  capability: GitHubRepositoryCreationCapabilityCheck,
): CloudRepositoryFailureCode | null {
  return (
    listing.failure?.code ??
    listing.pageFailure?.code ??
    capability.failure?.code ??
    null
  );
}

export function useAddWorkspaceCloudGit({
  cloudGit,
  controller,
  organization,
  onSourceChange,
}: UseAddWorkspaceCloudGitOptions): AddWorkspaceCloudGit {
  const [restored] = useState(() => restoreDraft(cloudGit));
  const [source, setSource] = useState<AddWorkspaceCloudSource>(
    restored.source,
  );
  const [lastRepositorySource, setLastRepositorySource] =
    useState<AddWorkspaceRepositorySource>(
      isAddWorkspaceRepositorySource(restored.source)
        ? restored.source
        : 'github',
    );
  const [inputs, setInputs] = useState(restored.inputs);
  const [selection, setSelection] = useState<RepositorySelection | null>(null);
  const [restoreId, setRestoreId] = useState(restored.providerRepoId);
  const [search, setSearchValue] = useState('');

  const offered = cloudGit !== undefined && controller !== null;
  const repositorySource =
    offered && isAddWorkspaceRepositorySource(source) ? source : null;
  const connection = controller?.connection ?? null;
  const githubLogin = connection?.githubLogin ?? null;
  const generation = connectionGeneration(connection);
  const organizationNotice = organizationNoticeFor(organization, connection);
  // In an organization only its own installation is offered (REG-3091).
  const accounts = choosableAccounts(connection).filter(
    (target) =>
      organization === undefined ||
      target.installationId === organization.githubInstallationId,
  );
  const installationId = accountInEffect(
    repositorySource,
    inputs.installationId,
    accounts,
    githubLogin,
  );
  const parsedUrl = parseGitHubRepositoryUrl(inputs.url);
  const accountReady =
    organizationNotice === null &&
    accountReadyFor(repositorySource, installationId, parsedUrl, controller);

  const listing = useGitHubCloudRepositories({
    userId: cloudGit?.userId ?? '',
    installationId: repositorySource === 'github' ? installationId : null,
    connectionGeneration: generation,
    query: search,
    enabled: repositorySource === 'github' && accountReady,
  });
  const capability = useGitHubRepositoryCreationCapability({
    userId: cloudGit?.userId ?? '',
    installationId: repositorySource === 'create-new' ? installationId : null,
    connectionGeneration: generation,
    enabled: repositorySource === 'create-new' && accountReady,
  });

  const scope = JSON.stringify([cloudGit?.userId, installationId, generation]);
  const availableRow = (id: string): ListedRepository | undefined =>
    listing.repositories.find(
      (row) =>
        row.providerRepoId === id && repositoryUnavailableReason(row) === null,
    );
  if (restoreId !== null && listing.loaded) {
    const row = availableRow(restoreId);
    if (row) setSelection({ scope, row });
    setRestoreId(null);
  }
  const confirmed = selection?.scope === scope ? selection.row : undefined;
  // A newer listing can revoke eligibility even while the sheet is open.
  const current =
    confirmed &&
    listing.repositories.find(
      (row) => row.providerRepoId === confirmed.providerRepoId,
    );
  if (current && repositoryUnavailableReason(current)) setSelection(null);
  const selectedRepository = current ?? confirmed;
  const selectedRepositoryId = selectedRepository?.providerRepoId ?? null;

  useConnectionChangeCheck(
    controller,
    failedRequestCode(listing, capability),
    `${repositorySource ?? ''}\u0000${installationId ?? ''}`,
    listing,
  );

  const persist = useCallback(
    (
      nextSource: AddWorkspaceCloudSource,
      nextInputs: AddWorkspaceRepositoryInputs,
      providerRepoId: string | null,
    ): void => {
      if (cloudGit === undefined) return;
      writeRepositoryCreateDraft(cloudGit.userId, {
        source: nextSource,
        inputs: draftInputs(nextInputs, providerRepoId),
      });
    },
    [cloudGit],
  );

  const updateInputs = (patch: Partial<AddWorkspaceRepositoryInputs>): void => {
    const next = { ...inputs, ...patch };
    setInputs(next);
    persist(source, next, selectedRepositoryId);
  };

  const selectSource = (next: AddWorkspaceCloudSource, url?: string): void => {
    if (next === source) return;
    // A URL entered on New project and the move to GitHub must survive
    // the connection round trip as a single draft update.
    const nextInputs = url === undefined ? inputs : { ...inputs, url };
    if (nextInputs !== inputs) setInputs(nextInputs);
    setSource(next);
    if (isAddWorkspaceRepositorySource(next)) setLastRepositorySource(next);
    persist(next, nextInputs, selectedRepositoryId);
    onSourceChange(next);
  };

  const selectRepository = (providerRepoId: string): void => {
    const row = availableRow(providerRepoId);
    if (!row) return;
    setSelection({ scope, row });
    persist(source, inputs, providerRepoId);
  };

  const recoverCreatedRepository = (next: 'github' | 'url'): void => {
    const name = inputs.newRepoName.trim();
    const login =
      accounts.find((target) => target.installationId === installationId)
        ?.accountLogin ?? null;
    const patched: AddWorkspaceRepositoryInputs =
      next === 'url' && login !== null && isGitHubRepositoryName(name)
        ? { ...inputs, url: `https://github.com/${login}/${name}` }
        : {
            ...inputs,
            installationId: installationId ?? inputs.installationId,
          };
    setInputs(patched);
    setSelection(null);
    setRestoreId(null);
    if (next === 'github') setSearchValue(name);
    setSource(next);
    setLastRepositorySource(next);
    persist(next, patched, null);
    onSourceChange(next);
  };

  const submission = repositorySubmission({
    repositorySource,
    ready: accountReady && controllerIdle(controller),
    installationId,
    inputs,
    parsedUrl,
    selectedRow: selectedRepository,
    capability,
  });

  return {
    offered,
    organizationNotice,
    source,
    lastRepositorySource,
    repositorySource,
    selectSource,
    inputs,
    installationId,
    accounts,
    selectAccount: (next) => {
      if (next === installationId) return;
      setSelection(null);
      setRestoreId(null);
      setSearchValue('');
      const patched = { ...inputs, installationId: next };
      setInputs(patched);
      persist(source, patched, null);
    },
    search,
    setSearch: setSearchValue,
    selectedRepository,
    selectRepository,
    setProjectName: (projectName) => {
      // A name alone belongs to the form. Persist it only for a GitHub round trip.
      if (source === 'cowork') setInputs({ ...inputs, projectName });
      else updateInputs({ projectName });
    },
    setUrl: (url) => updateInputs({ url }),
    setNewRepoName: (newRepoName) => updateInputs({ newRepoName }),
    setNewRepoPrivate: (newRepoPrivate) => updateInputs({ newRepoPrivate }),
    setNewRepoDescription: (newRepoDescription) =>
      updateInputs({ newRepoDescription }),
    parsedUrl,
    accountReady,
    listing,
    capability,
    submission,
    recoverCreatedRepository,
  };
}

function repositorySubmission({
  repositorySource,
  ready,
  installationId,
  inputs,
  parsedUrl,
  selectedRow,
  capability,
}: {
  readonly repositorySource: AddWorkspaceRepositorySource | null;
  readonly ready: boolean;
  readonly installationId: string | null;
  readonly inputs: AddWorkspaceRepositoryInputs;
  readonly parsedUrl: GitHubRepositoryUrlParseResult;
  readonly selectedRow:
    | { readonly providerRepoId: string; readonly name: string }
    | undefined;
  readonly capability: GitHubRepositoryCreationCapabilityCheck;
}): AddWorkspaceRepositorySubmission | null {
  if (!ready || repositorySource === null) return null;
  switch (repositorySource) {
    case 'github':
      return installationId === null || selectedRow === undefined
        ? null
        : {
            name: selectedRow.name,
            repository: {
              source: 'github-picker',
              installationId,
              providerRepoId: selectedRow.providerRepoId,
            },
          };
    case 'url':
      return parsedUrl.ok
        ? {
            name: parsedUrl.repo,
            repository: { source: 'github-url', url: inputs.url.trim() },
          }
        : null;
    case 'create-new': {
      const name = inputs.newRepoName.trim();
      const description = inputs.newRepoDescription.trim();
      if (
        installationId === null ||
        capability.status !== 'answered' ||
        capability.capability?.state !== 'READY' ||
        !isGitHubRepositoryName(name) ||
        description.length > GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH
      ) {
        return null;
      }
      return {
        name,
        repository: {
          source: 'create-new',
          installationId,
          name,
          private: inputs.newRepoPrivate,
          ...(description === '' ? {} : { description }),
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

/** The step's `onReady`: readiness is read from the controller directly. */
function ignoreReady(): void {}

interface AccountLabel {
  readonly label: string;
  readonly ink: string;
}

function accountLabel(
  target: GitHubCloudTargetDto,
  source: AddWorkspaceRepositorySource,
  githubLogin: string | null,
  capability: GitHubRepositoryCreationCapabilityCheck,
  selected: boolean,
): AccountLabel | null {
  if (target.state !== 'ACTIVE') {
    const presentation = GITHUB_CLOUD_TARGET_PRESENTATION[target.state];
    return { label: presentation.label, ink: presentation.ink };
  }
  if (source !== 'create-new') return null;
  const answered =
    selected && capability.capability?.installationId === target.installationId
      ? capability.capability.state
      : null;
  const blocker =
    knownCreationBlocker(target, githubLogin) ??
    (answered === 'READY' ? null : answered);
  if (blocker === null) return null;
  return {
    label: GITHUB_REPOSITORY_CREATION_CAPABILITY_PRESENTATION[blocker].label,
    ink: blocker === 'OWNER_MISMATCH' ? 'fg-secondary' : 'fg-warning',
  };
}

interface AccountChoicesProps {
  readonly state: AddWorkspaceCloudGit;
  readonly source: AddWorkspaceRepositorySource;
  readonly githubLogin: string | null;
}

/**
 * The accounts the app is installed on, each a toggle that states its
 * condition as text. Choosing an unusable one is allowed: the Connect step
 * under it then says why and offers the fix, rather than an empty list.
 */
function AccountChoices({
  state,
  source,
  githubLogin,
}: AccountChoicesProps): JSX.Element {
  const labelId = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-s font-medium fg-secondary">
        {ADD_WORKSPACE_SOURCE_COPY.account}
      </span>
      <Surface
        role="group"
        aria-labelledby={labelId}
        variant="outline"
        className="overflow-hidden"
      >
        <div className="flex flex-col divide-y">
          {state.accounts.map((target) => {
            const selected = target.installationId === state.installationId;
            const label = accountLabel(
              target,
              source,
              githubLogin,
              state.capability,
              selected,
            );
            const kind =
              target.accountType === 'Organization'
                ? 'Organization'
                : 'Personal account';
            const coverage =
              target.repositorySelection === 'all'
                ? 'all repositories'
                : 'selected repositories';
            return (
              <ControlButton
                presentation="cloud-repository-account"
                key={target.id}
                type="button"
                aria-pressed={selected}
                data-testid={`chat-add-workspace-account-${target.installationId}`}
                data-target-state={target.state}
                onClick={() => state.selectAccount(target.installationId)}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span
                    title={target.accountLogin}
                    className="truncate text-s font-medium fg-primary"
                  >
                    {target.accountLogin}
                  </span>
                  <span className="text-xs fg-tertiary">{`${kind}, ${coverage}`}</span>
                </span>
                {label ? (
                  <span className={`shrink-0 text-xs font-medium ${label.ink}`}>
                    {label.label}
                  </span>
                ) : null}
              </ControlButton>
            );
          })}
        </div>
      </Surface>
      {state.installationId === null ? (
        <span className="text-xs fg-secondary">
          {source === 'create-new'
            ? ADD_WORKSPACE_SOURCE_COPY.chooseCreateAccount
            : ADD_WORKSPACE_SOURCE_COPY.chooseAccount}
        </span>
      ) : null}
    </div>
  );
}

function RepositoryChoice({
  state,
  onEdit,
}: {
  readonly state: AddWorkspaceCloudGit;
  readonly onEdit: () => void;
}): JSX.Element {
  const { listing, selectedRepository } = state;
  const [open, setOpen] = useState(false);
  const hasSelection = selectedRepository !== undefined;
  // A return from GitHub can mount both dialogs together. Let the base
  // register its portal and focus target before presenting the sheet.
  useEffect(() => {
    if (hasSelection) return;
    const frame = requestAnimationFrame(() => setOpen(true));
    return () => cancelAnimationFrame(frame);
  }, [hasSelection]);
  const [previousSearch, setPreviousSearch] = useState(state.search);
  const view = describeRepositoryListing({
    nextCursor: listing.nextCursor,
    searchIncomplete: listing.searchIncomplete,
    repositorySelection: listing.repositorySelection,
    query: listing.appliedQuery,
  });
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <span className="truncate text-s">
          {selectedRepository?.fullName ?? 'Repository'}
        </span>
        <Button
          type="button"
          size="compact"
          onClick={() => {
            setPreviousSearch(state.search);
            setOpen(true);
          }}
        >
          Browse
        </Button>
      </div>
      {open && (
        <ProjectRepositoryPicker
          mode="single"
          cancel={() => {
            state.setSearch(previousSearch);
            setOpen(false);
          }}
          confirm={(id) => {
            state.selectRepository(id);
            onEdit();
            setOpen(false);
          }}
          testId="chat-add-workspace-repo"
          repositories={listing.repositories.map(repositoryPickerRow)}
          loading={listing.loading}
          error={listing.failure?.message ?? ''}
          search={state.search}
          onSearchChange={state.setSearch}
          selectedId={selectedRepository?.providerRepoId ?? null}
          retry={listing.retry}
          paging={{
            hasMore: view.hasMore,
            loadingMore: listing.loadingMore,
            error: listing.pageFailure?.message,
            onLoadMore: listing.loadMore,
          }}
          noMatchMessage={view.noMatchMessage}
          notice={listing.loaded ? view.notice : undefined}
        />
      )}
    </>
  );
}

function UrlField({
  state,
  onEdit,
}: {
  readonly state: AddWorkspaceCloudGit;
  readonly onEdit: () => void;
}): JSX.Element {
  const [touched, setTouched] = useState(false);
  const invalid =
    touched && state.inputs.url.trim() !== '' && !state.parsedUrl.ok;
  return (
    <FormField
      label={ADD_WORKSPACE_SOURCE_COPY.repositoryUrl}
      error={
        invalid
          ? CLOUD_REPOSITORY_ERROR_COPY['cloud-repository-url-invalid']
          : null
      }
      dataTestId="chat-add-workspace-url-field"
    >
      {(control) => (
        <TextInput
          {...control}
          value={state.inputs.url}
          maxLength={GITHUB_REPOSITORY_URL_MAX_LENGTH}
          placeholder={ADD_WORKSPACE_SOURCE_COPY.repositoryUrlPlaceholder}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onBlur={() => setTouched(true)}
          onChange={(event) => {
            state.setUrl(event.target.value);
            onEdit();
          }}
          data-testid="chat-add-workspace-url"
        />
      )}
    </FormField>
  );
}

interface CapabilityStatusProps {
  readonly capability: GitHubRepositoryCreationCapabilityCheck;
  readonly controller: GitHubCloudConnectionController;
}

/** Whether Create new can use the chosen account, and the fix when not. */
function CreationCapabilityStatus({
  capability,
  controller,
}: CapabilityStatusProps): JSX.Element | null {
  if (capability.status === 'checking') {
    return (
      <p
        role="status"
        data-testid="chat-add-workspace-capability"
        className="flex items-center gap-2 text-xs fg-secondary"
      >
        <LoadingSpinner decorative quiet />
        {ADD_WORKSPACE_SOURCE_COPY.checkingCapability}
      </p>
    );
  }
  const checkAgain = (
    <NoticeButton
      variant="secondary"
      data-testid="chat-add-workspace-capability-check"
      onClick={capability.check}
    >
      {ADD_WORKSPACE_SOURCE_COPY.checkAgain}
    </NoticeButton>
  );
  if (capability.status === 'failed' && capability.failure !== null) {
    return (
      <Notice
        errorSource="chat-add-workspace-capability"
        data-testid="chat-add-workspace-capability"
        intent="destructive"
        actions={checkAgain}
      >
        {capability.failure.message}
      </Notice>
    );
  }
  const answer = capability.capability;
  if (
    capability.status !== 'answered' ||
    answer === null ||
    answer.state === 'READY'
  ) {
    return null;
  }
  const presentation =
    GITHUB_REPOSITORY_CREATION_CAPABILITY_PRESENTATION[answer.state];
  const fixedOnGitHub =
    answer.state === 'NEEDS_APPROVAL' || answer.state === 'NEEDS_INSTALL';
  return (
    <Notice
      data-testid="chat-add-workspace-capability"
      data-capability-state={answer.state}
      intent="attention"
      title={presentation.label}
      actions={
        fixedOnGitHub ? (
          <>
            {checkAgain}
            <NoticeButton
              variant="primary"
              data-testid="chat-add-workspace-capability-manage"
              aria-disabled={controller.busy !== null || undefined}
              onClick={() => {
                if (controller.busy === null) {
                  void controller.connect({ intent: 'install' });
                }
              }}
            >
              {ADD_WORKSPACE_SOURCE_COPY.manageAccess}
            </NoticeButton>
          </>
        ) : undefined
      }
    >
      {presentation.hint}
    </Notice>
  );
}

function CreateNewFields({
  state,
  controller,
  onEdit,
}: {
  readonly state: AddWorkspaceCloudGit;
  readonly controller: GitHubCloudConnectionController;
  readonly onEdit: () => void;
}): JSX.Element {
  const [nameTouched, setNameTouched] = useState(false);
  const name = state.inputs.newRepoName.trim();
  const nameInvalid =
    nameTouched && name !== '' && !isGitHubRepositoryName(name);
  const accountLogin =
    state.accounts.find(
      (target) => target.installationId === state.installationId,
    )?.accountLogin ?? null;
  return (
    <div className="flex flex-col gap-3">
      {state.accountReady ? (
        <CreationCapabilityStatus
          capability={state.capability}
          controller={controller}
        />
      ) : null}
      <FormField
        label={ADD_WORKSPACE_SOURCE_COPY.repositoryName}
        error={
          nameInvalid
            ? CLOUD_REPOSITORY_ERROR_COPY['cloud-repository-name-invalid']
            : null
        }
        dataTestId="chat-add-workspace-new-repo-name-field"
      >
        {(control) => (
          <TextInput
            {...control}
            value={state.inputs.newRepoName}
            maxLength={GITHUB_REPOSITORY_NAME_MAX_LENGTH}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            onBlur={() => setNameTouched(true)}
            onChange={(event) => {
              state.setNewRepoName(event.target.value);
              onEdit();
            }}
            data-testid="chat-add-workspace-new-repo-name"
          />
        )}
      </FormField>
      <ChoiceField
        label={ADD_WORKSPACE_SOURCE_COPY.privateRepository}
        checked={state.inputs.newRepoPrivate}
        onChange={(event) => {
          state.setNewRepoPrivate(event.target.checked);
          onEdit();
        }}
        data-testid="chat-add-workspace-new-repo-private"
      />
      <FormField label={ADD_WORKSPACE_SOURCE_COPY.description}>
        {(control) => (
          <TextInput
            {...control}
            value={state.inputs.newRepoDescription}
            maxLength={GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH}
            onChange={(event) => {
              state.setNewRepoDescription(event.target.value);
              onEdit();
            }}
            data-testid="chat-add-workspace-new-repo-description"
          />
        )}
      </FormField>
      <p
        data-testid="chat-add-workspace-new-repo-hint"
        className="text-xs fg-secondary"
      >
        {createNewSideEffectCopy(accountLogin)}
      </p>
    </div>
  );
}

function AddWorkspaceOrgGitHubNotice({
  notice,
  controller,
}: {
  readonly notice: AddWorkspaceOrgGitHubNotice;
  readonly controller: GitHubCloudConnectionController;
}): JSX.Element {
  return (
    <Notice
      role="none"
      data-testid="chat-add-workspace-org-github"
      data-notice-kind={notice.kind}
      actions={
        notice.kind === 'not-installed' ? (
          <NoticeButton
            variant="primary"
            data-testid="chat-add-workspace-org-github-install"
            aria-disabled={controller.busy !== null || undefined}
            onClick={() => {
              if (controller.busy === null) {
                void controller.connect({ intent: 'install' });
              }
            }}
          >
            {ADD_WORKSPACE_ORG_GITHUB_COPY.install}
          </NoticeButton>
        ) : undefined
      }
    >
      {notice.kind === 'not-connected'
        ? ADD_WORKSPACE_ORG_GITHUB_COPY.notConnected(notice.organizationName)
        : ADD_WORKSPACE_ORG_GITHUB_COPY.notInstalled(notice.organizationName)}
    </Notice>
  );
}

export interface AddWorkspaceCloudGitSourceProps {
  readonly state: AddWorkspaceCloudGit;
  /** The dialog's one controller. */
  readonly controller: GitHubCloudConnectionController;
  readonly source: AddWorkspaceRepositorySource;
  /** A create is in flight: every control is locked. */
  readonly busy: boolean;
  /** An input changed: a failure shown for the previous input no longer applies. */
  readonly onEdit: () => void;
}

export function AddWorkspaceCloudGitSource({
  state,
  controller,
  source,
  busy,
  onEdit,
}: AddWorkspaceCloudGitSourceProps): JSX.Element {
  const githubLogin = controller.connection?.githubLogin ?? null;
  const stepSelection: GitHubCloudSelectedAccount =
    source === 'url'
      ? {
          selectedAccountLogin: state.parsedUrl.ok
            ? state.parsedUrl.owner
            : undefined,
        }
      : { selectedInstallationId: state.installationId ?? undefined };
  return (
    <fieldset
      disabled={busy}
      data-testid="chat-add-workspace-cloud-git"
      data-source={source}
      className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
    >
      {state.organizationNotice !== null ? (
        // The organization's installation can't be used: nothing else applies.
        <AddWorkspaceOrgGitHubNotice
          notice={state.organizationNotice}
          controller={controller}
        />
      ) : (
        <>
          {source === 'url' ? (
            <UrlField state={state} onEdit={onEdit} />
          ) : state.accounts.length > 0 ? (
            <AccountChoices
              state={state}
              source={source}
              githubLogin={githubLogin}
            />
          ) : null}
          <GitHubCloudConnectStep
            controller={controller}
            onReady={ignoreReady}
            {...stepSelection}
          />
          {source === 'github' && state.accountReady ? (
            <RepositoryChoice
              key={state.installationId}
              state={state}
              onEdit={onEdit}
            />
          ) : null}
          {source === 'create-new' ? (
            <CreateNewFields
              state={state}
              controller={controller}
              onEdit={onEdit}
            />
          ) : null}
        </>
      )}
    </fieldset>
  );
}
