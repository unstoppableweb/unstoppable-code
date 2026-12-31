import {
  extractCreateFromReferences,
  type CreateFromLinkReference,
  type ParsedGitHubRepositoryReference,
} from '@canopy/desktop-shared/lib/create-from-reference';
import type {
  BranchEntry,
  GitHubRepoSummary,
  ProbeCloneDestinationResponse,
  RepoSlug,
  ResolvePullRequestResponse,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  issueTrackerLabel,
  issueTrackerSearchFailureMessage,
  issueTrackerSearchFailureNeedsConnection,
  JIRA_ISSUE_TRACKER,
  jiraIssueUrl,
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerIssueSummary,
  type IssueTrackerSearchFailure,
  type IssueTrackerSearchResponse,
} from '@canopy/protocol/issue-trackers';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import { extractIpcErrorMessage, extractIpcErrorName } from '@/lib/errors';
import {
  isIssueNamed,
  issueSite,
  matchIssue,
  severalIssuesMessage,
  type WantedIssue,
} from '@/lib/issueTrackers';
import {
  isJiraOffered,
  offeredIssueTrackers,
  otherIssueTrackerShapes,
} from '@/lib/offeredIssueTrackers';
import { workspaceRepoPathForCreateFrom } from '@/lib/createFromSource';
import {
  isProjectIssueTrackerUndecided,
  issueTrackerOf,
  projectsUsingIssueTracker,
} from '@/lib/projectIssueTracker';
import { loadOrganizationIssueTrackers } from '@/stores/organizationIssueTrackerStore';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import type { HomeBranchTarget } from '@/stores/homeComposerStore';
import {
  chosenHomeLinkStartPoint,
  homeLinkChoicesFor,
  type HomeLinkChoices,
} from './homeLinkChoices';

export const HOME_LINK_RESOLVE_DEBOUNCE_MS = 300;

export type HomeLinkSelection =
  | { kind: 'none'; referenceKeys: string[] }
  | {
      kind: 'single';
      key: string;
      reference: CreateFromLinkReference;
      bareIdentifier: boolean;
      referenceKeys: string[];
    }
  | {
      kind: 'ambiguous';
      key: string;
      incomplete: boolean;
      references: CreateFromLinkReference[];
      referenceKeys: string[];
    };

export function selectHomeLink(
  text: string,
  dismissedKeys: readonly string[],
  chosenKey: string | null,
): HomeLinkSelection {
  const extracted = extractCreateFromReferences(
    text,
    otherIssueTrackerShapes(),
  );
  const referenceKeys = extracted.references.map((reference) => reference.key);
  const incompleteKey = `incomplete:${text}`;
  if (!extracted.complete) referenceKeys.push(incompleteKey);
  const dismissed = new Set(dismissedKeys);
  if (!extracted.complete && dismissed.has(incompleteKey))
    return { kind: 'none', referenceKeys };
  const active = extracted.references.filter(
    (reference) => !dismissed.has(reference.key),
  );
  const chosen =
    chosenKey === null
      ? undefined
      : active.find((reference) => reference.key === chosenKey);
  if (chosen) {
    return {
      kind: 'single',
      key: chosen.key,
      reference: chosen,
      bareIdentifier: isBareIdentifier(chosen),
      referenceKeys,
    };
  }
  if (active.length === 0 && extracted.complete)
    return { kind: 'none', referenceKeys };
  if (active.length === 1 && extracted.complete) {
    return {
      kind: 'single',
      key: active[0].key,
      reference: active[0],
      bareIdentifier: isBareIdentifier(active[0]),
      referenceKeys,
    };
  }
  return {
    kind: 'ambiguous',
    incomplete: !extracted.complete,
    key: `choose:${active.map((reference) => reference.key).join('|')}`,
    references: active,
    referenceKeys,
  };
}

function isBareIdentifier(reference: CreateFromLinkReference): boolean {
  return reference.kind === 'issue' && reference.providerId === null;
}

type LinkedIssueReference = Extract<CreateFromLinkReference, { kind: 'issue' }>;

function isOneSitesIssue({ key, site }: LinkedIssueReference): boolean {
  return Boolean(site) && key.endsWith(`@${site}`);
}

export function describeHomeLinkReference(
  reference: CreateFromLinkReference,
): string {
  switch (reference.kind) {
    case 'pr':
      return `${reference.owner}/${reference.repo}#${reference.number}`;
    case 'repository':
      return `${reference.owner}/${reference.repo}`;
    case 'issue':
      return isOneSitesIssue(reference)
        ? `${reference.identifier} (${reference.site})`
        : reference.identifier;
  }
}

export function pruneDismissedHomeLinkKeys(
  dismissedKeys: readonly string[],
  referenceKeys: readonly string[],
): string[] {
  const present = new Set(referenceKeys);
  return dismissedKeys.filter((key) => present.has(key));
}

export type HomeLinkPendingBranch =
  | { kind: 'default-branch' }
  | { kind: 'pr'; number: number; url: string }
  | {
      kind: 'issue';
      providerId: string;
      identifier: string;
      title: string;
      branchName: string;
    };

export interface HomeLinkRepository {
  owner: string;
  repo: string;
  repositoryKey: string;
  cloneUrl: string;
  isArchived: boolean;
}

export interface HomeLinkStartPoints {
  issueKey: string;
  selectedKey: string;
  options: { key: string; label: string }[];
}

export type HomeLinkPlan =
  | {
      kind: 'existing-project';
      workspaceId: string;
      workspaceName: string;
      branchTarget: HomeBranchTarget;
      repositoryKey?: string;
      repoPath?: string;
      issueContext?: HomeLinkIssueContext;
      startPoints?: HomeLinkStartPoints;
      issueFrom?: HomeLinkIssueSite;
    }
  | {
      kind: 'create-project';
      repository: HomeLinkRepository;
      pending: HomeLinkPendingBranch;
      issueContext?: HomeLinkIssueContext;
      startPoints?: HomeLinkStartPoints;
      choices?: HomeLinkChoices;
      issueFrom?: HomeLinkIssueSite;
      origin?: HomeLinkOrigin;
    };

export interface HomeLinkIssueSite {
  identifier: string;
  site: string;
  linkSite?: string;
}

export interface HomeLinkOrigin {
  site: string | null;
  keepsIssue: boolean;
}

export type HomeLinkIssueContext = Pick<
  IssueTrackerIssueSummary,
  'providerId' | 'id' | 'identifier' | 'title' | 'description' | 'url'
>;

export function homeLinkPromptWithIssueContext(
  prompt: string,
  issue?: HomeLinkIssueContext,
): string {
  if (!issue) return prompt;
  return [
    prompt,
    '',
    `${issueTrackerLabel(issue.providerId)} issue ${issue.identifier}: ${issue.title}`,
    issue.url,
    issue.description ?? '',
  ].join('\n');
}

export type HomeLinkAction =
  | { kind: 'retry' }
  | { kind: 'connect-github' }
  | { kind: 'sign-in-github' }
  | { kind: 'connect-issue-tracker'; providerId: string }
  | { kind: 'choose-project' }
  | {
      kind: 'use-project';
      workspaceId: string;
      label: string;
      leavesLinks?: true;
    }
  | { kind: 'add-new-project'; issueProjectId?: string }
  | { kind: 'choose-attachment'; issueKey: string; key: string; label: string }
  | { kind: 'switch-context'; workspaceId: string; label: string }
  | { kind: 'choose-reference'; key: string; label: string };

interface HomeLinkBlock {
  status: 'blocked';
  message: string;
  actions: HomeLinkAction[];
}

type HomeLinkOutcome = { status: 'ready'; plan: HomeLinkPlan } | HomeLinkBlock;

export type HomeLinkResolution = HomeLinkOutcome | { status: 'inactive' };

export type HomeLinkTargetState =
  | { status: 'idle' }
  | {
      status: 'resolving';
      key: string;
      fingerprint: string;
      previousPlan?: HomeLinkPlan;
    }
  | { status: 'inactive'; key: string; fingerprint: string }
  | {
      status: 'ready';
      key: string;
      fingerprint: string;
      plan: HomeLinkPlan;
    }
  | {
      status: 'blocked';
      key: string;
      fingerprint: string;
      message: string;
      actions: HomeLinkAction[];
      previousPlan?: HomeLinkPlan;
    }
  | {
      status: 'submitting';
      key: string;
      fingerprint: string;
      plan: HomeLinkPlan;
      progress: string;
      canCancel: boolean;
    };

export const IDLE_HOME_LINK_TARGET: HomeLinkTargetState = { status: 'idle' };

export interface HomeLinkResolveContext {
  workspaceId: string | null;
  workspaceSelectionExplicit: boolean;
  selectionYieldsToRepositoryMatch?: boolean;
  projects: readonly SidebarItem[];
  otherScopeProjects: readonly SidebarItem[];
  canCreatePersonalProject: boolean;
  choices?: HomeLinkChoices | null;
  onIssueTrackerChecked?: () => void;
}

export interface HomeLinkResolveDeps {
  getRepoSlug: (
    repoPath: string,
    options?: { fresh: true },
  ) => Promise<RepoSlug | null>;
  resolvePullRequest: (
    repoPath: string,
    reference: string,
  ) => Promise<ResolvePullRequestResponse>;
  searchIssues: (
    query: string,
    projectId: string | null,
    providerId?: string,
  ) => Promise<IssueTrackerSearchResponse>;
  listUserGitHubRepos: () => Promise<GitHubRepoSummary[]>;
}

export function homeLinkFingerprint(input: {
  key: string;
  mode: string;
  workspaceId: string | null;
  workspaceSelectionExplicit: boolean;
  scopeKey: string;
  projectsSignature: string;
  issueTracker: IssueTrackerConnection | null;
  issueTrackerUndecided: boolean;
  jiraOffered: boolean;
  connectionGeneration: number;
  retryGeneration: number;
  draftRevision?: string;
}): string {
  return JSON.stringify([
    input.key,
    input.mode,
    input.workspaceId,
    input.workspaceSelectionExplicit,
    input.scopeKey,
    input.projectsSignature,
    input.issueTracker,
    input.issueTrackerUndecided,
    input.jiraOffered,
    input.connectionGeneration,
    input.retryGeneration,
    input.draftRevision,
  ]);
}

export function homeLinkProjectsSignature(
  projects: readonly SidebarItem[],
): string {
  return projects
    .map((project) =>
      [
        project.id,
        workspaceRepoPathForCreateFrom(project) ?? '',
        JSON.stringify(project.owner),
        JSON.stringify(project.issueTracker),
        project.name,
      ].join(':'),
    )
    .join('|');
}

function slugKey(slug: RepoSlug): string {
  return `github.com/${slug.owner.toLowerCase()}/${slug.repo.toLowerCase()}`;
}

interface ProjectMatches {
  matches: SidebarItem[];
  unknown: boolean;
  failedProjects: SidebarItem[];
}

type RepositoryRead = { key: string | null } | { failed: true };

async function readRepository(
  project: SidebarItem,
  deps: Pick<HomeLinkResolveDeps, 'getRepoSlug'>,
  fresh = false,
): Promise<RepositoryRead> {
  const repoPath = workspaceRepoPathForCreateFrom(project);
  if (repoPath === null) return { key: null };
  try {
    const slug = await (fresh
      ? deps.getRepoSlug(repoPath, { fresh: true })
      : deps.getRepoSlug(repoPath));
    return { key: slug ? slugKey(slug) : null };
  } catch {
    return { failed: true };
  }
}

async function readRepositoryKey(
  project: SidebarItem,
  deps: Pick<HomeLinkResolveDeps, 'getRepoSlug'>,
  fresh = false,
): Promise<string | null> {
  const read = await readRepository(project, deps, fresh);
  return 'failed' in read ? null : read.key;
}

function unreadableRepository(
  project: SidebarItem,
  otherActions: readonly HomeLinkAction[] = [],
): HomeLinkBlock {
  return blocked(
    `Couldn’t read ${projectName(project)}’s repository. Try again.`,
    [{ kind: 'retry' }, ...otherActions],
  );
}

function unreadableSelection(
  project: SidebarItem,
  matches: readonly SidebarItem[] = [],
): HomeLinkBlock {
  return unreadableRepository(
    project,
    matches.length > 0
      ? projectChoiceActions(matches)
      : [{ kind: 'choose-project' }],
  );
}

async function findProjectsForRepository(
  projects: readonly SidebarItem[],
  repositoryKey: string,
  deps: Pick<HomeLinkResolveDeps, 'getRepoSlug'>,
): Promise<ProjectMatches> {
  const readable = projects.filter(
    (project) => workspaceRepoPathForCreateFrom(project) !== null,
  );
  const entries: { project: SidebarItem; read: RepositoryRead }[] = [];
  for (let offset = 0; offset < readable.length; offset += 8) {
    entries.push(
      ...(await Promise.all(
        readable.slice(offset, offset + 8).map(async (project) => ({
          project,
          read: await readRepository(project, deps),
        })),
      )),
    );
  }
  const projectsWhere = (
    matches: (read: RepositoryRead) => boolean,
  ): SidebarItem[] =>
    entries.filter(({ read }) => matches(read)).map(({ project }) => project);
  const failedProjects = projectsWhere((read) => 'failed' in read);
  return {
    matches: projectsWhere(
      (read) => 'key' in read && read.key === repositoryKey,
    ),
    unknown: entries.some(({ read }) => 'failed' in read || read.key === null),
    failedProjects,
  };
}

function projectName(project: SidebarItem): string {
  return getWorkspaceDisplayName(project);
}

function projectChoiceActions(
  projects: readonly SidebarItem[],
): HomeLinkAction[] {
  return projects.map((project): HomeLinkAction => ({
    kind: 'use-project',
    workspaceId: project.id,
    label: `Use ${projectName(project)}`,
  }));
}

function blocked(
  message: string,
  actions: HomeLinkAction[] = [],
): HomeLinkBlock {
  return { status: 'blocked', message, actions };
}

function classifyGitHubError(error: unknown): HomeLinkBlock {
  const message = extractIpcErrorMessage(error);
  if (/rate limit|429|too many requests/i.test(message)) {
    return blocked('GitHub is rate limiting requests. Try again shortly.', [
      { kind: 'retry' },
    ]);
  }
  if (
    /auth|token|credential|connect(?!ion)|401|sign in|log in/i.test(message)
  ) {
    return blocked('Connect GitHub to add this repository as a project.', [
      { kind: 'sign-in-github' },
      { kind: 'retry' },
    ]);
  }
  if (/404|not found|access denied|forbidden/i.test(message)) {
    return blocked(
      'The GitHub resource was not found or you don’t have access. Check the link and connection, then try again.',
      [{ kind: 'connect-github' }, { kind: 'retry' }],
    );
  }
  return blocked(`Couldn’t reach GitHub: ${message}`, [{ kind: 'retry' }]);
}

async function branchTargetForExistingProject(
  project: SidebarItem,
  pending: HomeLinkPendingBranch,
  deps: Pick<HomeLinkResolveDeps, 'resolvePullRequest'>,
): Promise<
  { ok: true; branchTarget: HomeBranchTarget } | { ok: false; message: string }
> {
  if (pending.kind === 'default-branch') {
    return { ok: true, branchTarget: { kind: 'new-worktree' } };
  }
  if (pending.kind === 'issue') {
    return { ok: true, branchTarget: pending };
  }
  const repoPath = workspaceRepoPathForCreateFrom(project);
  if (repoPath === null) {
    return {
      ok: false,
      message: `${projectName(project)} has no repository to open PR #${pending.number} in.`,
    };
  }
  try {
    const pr = await deps.resolvePullRequest(repoPath, pending.url);
    return {
      ok: true,
      branchTarget: {
        kind: 'pr',
        number: pr.number,
        title: pr.title,
        headRefName: pr.headRefName,
        url: pr.url,
      },
    };
  } catch (error: unknown) {
    return { ok: false, message: extractIpcErrorMessage(error) };
  }
}

async function readyForProject(
  project: SidebarItem,
  pending: HomeLinkPendingBranch,
  deps: HomeLinkResolveDeps,
  repositoryKey?: string,
): Promise<HomeLinkOutcome> {
  const result = await branchTargetForExistingProject(project, pending, deps);
  if (!result.ok) return blocked(result.message, [{ kind: 'retry' }]);
  return {
    status: 'ready',
    plan: {
      kind: 'existing-project',
      workspaceId: project.id,
      workspaceName: projectName(project),
      branchTarget: result.branchTarget,
      repoPath: workspaceRepoPathForCreateFrom(project) ?? undefined,
      ...(repositoryKey ? { repositoryKey } : {}),
    },
  };
}

async function yieldSelectionToRepositoryMatch(
  selected: SidebarItem,
  candidate: SidebarItem,
  repository: ParsedGitHubRepositoryReference,
  pending: HomeLinkPendingBranch,
  deps: HomeLinkResolveDeps,
): Promise<HomeLinkOutcome> {
  const [selectedRead, candidateKey] = await Promise.all([
    readRepository(selected, deps, true),
    readRepositoryKey(candidate, deps, true),
  ]);
  if ('failed' in selectedRead) {
    return unreadableSelection(
      selected,
      candidateKey === repository.repositoryKey ? [candidate] : [],
    );
  }
  if (selectedRead.key === repository.repositoryKey) {
    return readyForProject(selected, pending, deps, repository.repositoryKey);
  }
  if (candidateKey !== repository.repositoryKey) {
    return blocked(
      `Couldn’t confirm that ${projectName(candidate)} is connected to ${repository.owner}/${repository.repo}. Try again.`,
      [{ kind: 'retry' }],
    );
  }
  return readyForProject(candidate, pending, deps, repository.repositoryKey);
}

async function resolveRepositoryDestination(
  repository: ParsedGitHubRepositoryReference,
  pending: HomeLinkPendingBranch,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
): Promise<HomeLinkOutcome> {
  const repoLabel = `${repository.owner}/${repository.repo}`;
  const { matches, unknown, failedProjects } = await findProjectsForRepository(
    context.projects,
    repository.repositoryKey,
    deps,
  );
  const selected = context.projects.find(
    (project) => project.id === context.workspaceId,
  );
  const explicitCodeProject =
    context.workspaceSelectionExplicit &&
    selected !== undefined &&
    selected.type !== 'cowork'
      ? selected
      : undefined;

  if (explicitCodeProject && matches.includes(explicitCodeProject)) {
    return readyForProject(
      explicitCodeProject,
      pending,
      deps,
      repository.repositoryKey,
    );
  }
  if (
    context.selectionYieldsToRepositoryMatch === true &&
    explicitCodeProject &&
    matches.length === 1
  ) {
    return yieldSelectionToRepositoryMatch(
      explicitCodeProject,
      matches[0],
      repository,
      pending,
      deps,
    );
  }
  if (explicitCodeProject && failedProjects.includes(explicitCodeProject)) {
    return unreadableSelection(explicitCodeProject, matches);
  }
  if (explicitCodeProject) {
    return blocked(
      `${projectName(explicitCodeProject)} isn’t connected to ${repoLabel}.`,
      matches.length > 0
        ? projectChoiceActions(matches)
        : [{ kind: 'add-new-project' }],
    );
  }
  if (matches.length === 1)
    return readyForProject(matches[0], pending, deps, repository.repositoryKey);
  if (matches.length > 1) {
    return blocked(
      `${repoLabel} is in more than one project. Choose one.`,
      projectChoiceActions(matches),
    );
  }
  if (unknown) {
    return blocked(
      `Couldn’t read every project’s repository, so adding ${repoLabel} might duplicate a project.`,
      [{ kind: 'retry' }, { kind: 'choose-project' }],
    );
  }

  const elsewhere = await findProjectsForRepository(
    context.otherScopeProjects,
    repository.repositoryKey,
    deps,
  );
  if (elsewhere.matches.length > 0) {
    return blocked(
      `${repoLabel} is already a project in another context. Switch context to use it.`,
      elsewhere.matches.map((project): HomeLinkAction => ({
        kind: 'switch-context',
        workspaceId: project.id,
        label: `Switch context for ${projectName(project)}`,
      })),
    );
  }
  if (elsewhere.unknown) {
    return blocked(
      'Couldn’t read a project’s repository in another context. Try again before adding this project.',
      [{ kind: 'retry' }],
    );
  }
  if (!context.canCreatePersonalProject) {
    return blocked(
      `Switch to Personal to add ${repoLabel} as a project, or choose a project here.`,
      [{ kind: 'choose-project' }],
    );
  }

  let summaries: GitHubRepoSummary[];
  try {
    summaries = await deps.listUserGitHubRepos();
  } catch (error: unknown) {
    return classifyGitHubError(error);
  }
  const summary = summaries.find(
    (candidate) => candidate.fullName.toLowerCase() === repoLabel,
  );
  if (!summary) {
    return blocked(
      `GitHub’s cached repository list doesn’t confirm access to ${repoLabel}. The list may be incomplete. Refresh your GitHub connection and try again, or choose a project.`,
      [
        { kind: 'connect-github' },
        { kind: 'retry' },
        { kind: 'choose-project' },
      ],
    );
  }
  return {
    status: 'ready',
    plan: {
      kind: 'create-project',
      repository: {
        owner: summary.ownerLogin,
        repo: summary.name,
        repositoryKey: repository.repositoryKey,
        cloneUrl: summary.cloneUrl,
        isArchived: summary.isArchived,
      },
      pending,
    },
  };
}

type IssueLookup =
  | { status: 'found'; issue: IssueTrackerIssueSummary }
  | { status: 'blocked' | 'missing'; resolution: HomeLinkBlock };

function issueBranchOf(
  issue: IssueTrackerIssueSummary,
): Extract<HomeLinkPendingBranch, { kind: 'issue' }> {
  return {
    kind: 'issue',
    providerId: issue.providerId,
    identifier: issue.identifier,
    title: issue.title,
    branchName: issue.branchName,
  };
}

function issueContextOf(issue: IssueTrackerIssueSummary): HomeLinkIssueContext {
  return {
    providerId: issue.providerId,
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url,
  };
}

function issueSiteToName(
  issue: IssueTrackerIssueSummary,
  origin: HomeLinkOrigin | undefined,
  isKept: boolean,
): { issueFrom?: HomeLinkIssueSite } {
  const site = issueSite(issue);
  if (site === null) return {};
  const linkSite =
    origin && origin.site !== null && origin.site !== site
      ? { linkSite: origin.site }
      : undefined;
  return isKept || linkSite || issue.providerId !== LINEAR_ISSUE_TRACKER.id
    ? { issueFrom: { identifier: issue.identifier, site, ...linkSite } }
    : {};
}

function isOnlyOnLinkSite(
  linked: Pick<IssueTrackerIssueSummary, 'url'>,
  other: Pick<IssueTrackerIssueSummary, 'url'>,
  origin: HomeLinkOrigin | undefined,
): boolean {
  const linkSite = origin?.site;
  const otherSite = issueSite(other);
  return (
    Boolean(linkSite) &&
    issueSite(linked) === linkSite &&
    otherSite !== null &&
    otherSite !== linkSite
  );
}

function issueKeyOf(
  issue: Pick<IssueTrackerIssueSummary, 'providerId' | 'id'>,
): string {
  return `${issue.providerId}:${issue.id}`;
}

function isSameIssue(
  a: Pick<IssueTrackerIssueSummary, 'providerId' | 'id'>,
  b: Pick<IssueTrackerIssueSummary, 'providerId' | 'id'>,
): boolean {
  return issueKeyOf(a) === issueKeyOf(b);
}

async function lookUpLinkedIssue(
  providerId: string,
  identifier: string,
  projectId: string | null,
  deps: HomeLinkResolveDeps,
  wanted: WantedIssue,
  keepsToProject = false,
): Promise<IssueLookup> {
  const connect: HomeLinkAction = { kind: 'connect-issue-tracker', providerId };
  const link =
    providerId === JIRA_ISSUE_TRACKER.id && wanted.onlySite && wanted.site
      ? jiraIssueUrl(wanted.site, identifier)
      : null;
  let response: IssueTrackerSearchResponse;
  try {
    response = await deps.searchIssues(
      link ?? identifier,
      projectId,
      keepsToProject ? undefined : providerId,
    );
  } catch (error: unknown) {
    const message = extractIpcErrorMessage(error);
    return {
      status: 'blocked',
      resolution: blocked(
        message,
        /connect|auth|credential|token/i.test(message)
          ? [connect, { kind: 'retry' }]
          : [{ kind: 'retry' }],
      ),
    };
  }
  const match = matchIssue(
    response.issues.filter(
      (candidate) =>
        candidate.providerId === providerId &&
        isIssueNamed(candidate, identifier),
    ),
    wanted,
  );
  if (match.status === 'one') return { status: 'found', issue: match.issue };
  if (match.status === 'several') {
    return {
      status: 'blocked',
      resolution: blocked(severalIssuesMessage(identifier, match.issues)),
    };
  }
  const failure = response.failures.find(
    (candidate) => candidate.providerId === providerId,
  );
  if (failure) {
    return {
      status: 'blocked',
      resolution: blocked(
        issueTrackerSearchFailureMessage(failure),
        issueTrackerSearchFailureNeedsConnection(failure)
          ? [connect, { kind: 'retry' }]
          : [{ kind: 'retry' }],
      ),
    };
  }
  const label = issueTrackerLabel(providerId);
  return {
    status: 'missing',
    resolution: blocked(
      `Couldn’t find ${identifier} in ${label}. Check that ${label} is connected and you can open the issue.`,
      [connect, { kind: 'retry' }],
    ),
  };
}

function issueProjectIdOf(context: HomeLinkResolveContext): string | null {
  if (context.workspaceSelectionExplicit) return context.workspaceId;
  const decision = context.choices?.project;
  return decision?.kind === 'add-repository' &&
    context.projects.some((project) => project.id === decision.projectId)
    ? decision.projectId
    : null;
}

async function resolveIssueDestination(
  providerId: string,
  identifier: string,
  wanted: WantedIssue,
  chosenByProject: boolean,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
): Promise<HomeLinkResolution> {
  const lookedUpProjectId = issueProjectIdOf(context);
  const lookup = await lookUpLinkedIssue(
    providerId,
    identifier,
    lookedUpProjectId,
    deps,
    wanted,
    chosenByProject,
  );
  if (lookup.status === 'missing' && chosenByProject)
    return { status: 'inactive' };
  if (lookup.status !== 'found') return lookup.resolution;
  return planFoundIssue(
    lookup.issue,
    lookedUpProjectId,
    context,
    deps,
    chosenByProject
      ? undefined
      : { site: wanted.site ?? null, keepsIssue: wanted.onlySite === true },
  );
}

function trackerNames(
  providerIds: readonly string[],
  joiner: 'and' | 'or',
): string {
  return providerIds.map(issueTrackerLabel).join(` ${joiner} `);
}

function connectActions(
  failures: readonly IssueTrackerSearchFailure[],
): HomeLinkAction[] {
  return [
    ...failures
      .filter(issueTrackerSearchFailureNeedsConnection)
      .map(({ providerId }): HomeLinkAction => ({
        kind: 'connect-issue-tracker',
        providerId,
      })),
    { kind: 'retry' },
  ];
}

function unresolvedIssueKey(
  identifier: string,
  failures: readonly IssueTrackerSearchFailure[],
): HomeLinkBlock {
  const unchecked = failures.filter(({ reason }) => reason !== 'not-connected');
  if (unchecked.length > 0)
    return blocked(
      unchecked.map(issueTrackerSearchFailureMessage).join(' '),
      connectActions(failures),
    );
  const searched = offeredIssueTrackers()
    .map(({ id }) => id)
    .filter((id) => !failures.some(({ providerId }) => providerId === id));
  return searched.length === 0
    ? blocked(
        `Connect ${trackerNames(
          failures.map(({ providerId }) => providerId),
          'or',
        )} to look up ${identifier}.`,
        connectActions(failures),
      )
    : blocked(
        `Couldn’t find ${identifier} in ${trackerNames(searched, 'or')}. Check that you can open the issue.`,
        connectActions(failures),
      );
}

async function resolveUnchosenIssueKey(
  identifier: string,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
): Promise<HomeLinkResolution> {
  const projectId = issueProjectIdOf(context);
  let response: IssueTrackerSearchResponse;
  try {
    response = await deps.searchIssues(identifier, projectId);
  } catch (error: unknown) {
    reportClientAppError(error);
    return blocked(extractIpcErrorMessage(error), [{ kind: 'retry' }]);
  }
  const { failures } = response;
  const issues = response.issues.filter((issue) =>
    isIssueNamed(issue, identifier),
  );
  const claimants = [...new Set(issues.map(({ providerId }) => providerId))];
  if (claimants.length > 1)
    return blocked(
      `${identifier} is an issue in ${trackerNames(claimants, 'and')}. Use the issue’s link to choose one.`,
    );
  const match = matchIssue(issues);
  if (match.status === 'none') return unresolvedIssueKey(identifier, failures);
  const unchecked = failures.find(
    ({ providerId, reason }) =>
      reason !== 'not-connected' && !claimants.includes(providerId),
  );
  if (unchecked)
    return blocked(
      `${identifier} is an issue in ${trackerNames(claimants, 'and')}, but ${issueTrackerLabel(unchecked.providerId)} couldn’t be checked for it. ${issueTrackerSearchFailureMessage(unchecked)}`,
      connectActions([unchecked]),
    );
  return match.status === 'several'
    ? blocked(severalIssuesMessage(identifier, match.issues))
    : planFoundIssue(match.issue, projectId, context, deps);
}

async function planIssueOfProject(
  issue: IssueTrackerIssueSummary,
  projectId: string,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
  origin: HomeLinkOrigin | undefined,
): Promise<HomeLinkOutcome> {
  const resolution = await planFoundIssue(
    issue,
    projectId,
    {
      ...context,
      workspaceId: projectId,
      workspaceSelectionExplicit: true,
      selectionYieldsToRepositoryMatch: false,
    },
    deps,
    origin,
  );
  if (
    resolution.status !== 'blocked' ||
    context.workspaceSelectionExplicit ||
    !resolution.actions.some((action) => action.kind === 'use-project')
  )
    return resolution;
  return {
    ...resolution,
    actions: [...resolution.actions, { kind: 'choose-project' }],
  };
}

interface IssueStartPoint {
  key: string;
  repository: ParsedGitHubRepositoryReference | null;
  pending: HomeLinkPendingBranch;
  isLinked: boolean;
}

type LinkedRepository = Extract<
  CreateFromLinkReference,
  { kind: 'pr' | 'repository' }
>;

function linkedRepositoriesOf(
  issue: IssueTrackerIssueSummary,
): LinkedRepository[] {
  if (issue.attachmentsComplete !== true) return [];
  const links = new Map<string, LinkedRepository>();
  for (const attachment of issue.attachments ?? [])
    for (const reference of extractCreateFromReferences(attachment.url)
      .references)
      if (reference.kind !== 'issue') links.set(reference.key, reference);
  return [...links.values()];
}

function issueStartPoints(
  issue: IssueTrackerIssueSummary,
  links: readonly LinkedRepository[],
): IssueStartPoint[] {
  const issueBranch = issueBranchOf(issue);
  const pullRequests = links.flatMap((link): IssueStartPoint[] =>
    link.kind === 'pr'
      ? [
          {
            key: link.key,
            repository: link,
            pending: { kind: 'pr', number: link.number, url: link.url },
            isLinked: true,
          },
        ]
      : [],
  );
  const repositories = new Map(links.map((link) => [link.repositoryKey, link]));
  if (repositories.size === 0)
    return [
      {
        key: 'issue-branch',
        repository: null,
        pending: issueBranch,
        isLinked: false,
      },
      {
        key: 'new-branch',
        repository: null,
        pending: { kind: 'default-branch' },
        isLinked: false,
      },
    ];
  const branches = [...repositories.values()].map(
    (repository): IssueStartPoint => ({
      key: repository.repositoryKey,
      repository,
      pending: issueBranch,
      isLinked: !pullRequests.some(
        (pullRequest) =>
          pullRequest.repository?.repositoryKey === repository.repositoryKey,
      ),
    }),
  );
  return [
    ...pullRequests,
    ...branches,
    ...branches.map(({ key, repository }): IssueStartPoint => ({
      key: `new:${key}`,
      repository,
      pending: { kind: 'default-branch' },
      isLinked: false,
    })),
  ];
}

function linkedStartPointLabel({
  repository,
  pending,
}: IssueStartPoint): string {
  const repoLabel = repository ? `${repository.owner}/${repository.repo}` : '';
  return pending.kind === 'pr' ? `${repoLabel}#${pending.number}` : repoLabel;
}

function startPointLabel(
  { repository, pending }: IssueStartPoint,
  destination: IssueStartPoint,
): string {
  const elsewhere =
    repository &&
    repository.repositoryKey !== destination.repository?.repositoryKey
      ? ` in ${repository.owner}/${repository.repo}`
      : '';
  switch (pending.kind) {
    case 'pr':
      return `PR #${pending.number}${elsewhere}`;
    case 'issue':
      return `Branch ${pending.branchName}${elsewhere}`;
    case 'default-branch':
      return `New branch from the default branch${elsewhere}`;
  }
}

function startPointsToOffer(
  issue: IssueTrackerIssueSummary,
  startPoints: readonly IssueStartPoint[],
  selected: IssueStartPoint,
  keepsToRepository: boolean,
): HomeLinkStartPoints {
  return {
    issueKey: issueKeyOf(issue),
    selectedKey: selected.key,
    options: startPoints
      .filter(
        (startPoint) =>
          startPoint.repository?.repositoryKey ===
            selected.repository?.repositoryKey ||
          (startPoint.isLinked && !keepsToRepository),
      )
      .map((startPoint) => ({
        key: startPoint.key,
        label: startPointLabel(startPoint, selected),
      })),
  };
}

async function offerWaysOut(
  pendingOutcome: Promise<HomeLinkOutcome>,
  explicitProject: SidebarItem | undefined,
  issueProjectId: string | null,
  start: IssueStartPoint,
): Promise<HomeLinkOutcome> {
  const outcome = await pendingOutcome;
  if (outcome.status !== 'blocked') return outcome;
  const addsProject = outcome.actions.some(
    ({ kind }) => kind === 'add-new-project',
  );
  const usesProjects = outcome.actions.some(
    ({ kind }) => kind === 'use-project',
  );
  if (!addsProject && !usesProjects) return outcome;
  if (outcome.actions.some(({ kind }) => kind === 'retry')) return outcome;
  const actions = outcome.actions.filter(
    ({ kind }) => kind !== 'add-new-project',
  );
  let { message } = outcome;
  if (explicitProject) {
    const link = linkedStartPointLabel(start);
    const useProject = `Use ${projectName(explicitProject)}`;
    const nameIsTaken = actions.some(
      (action) => action.kind === 'use-project' && action.label === useProject,
    );
    const label = nameIsTaken ? `${useProject} without ${link}` : useProject;
    if (!nameIsTaken) message += ` “${label}” starts without ${link}.`;
    actions.push({
      kind: 'use-project',
      workspaceId: explicitProject.id,
      label,
      leavesLinks: true,
    });
  }
  if (addsProject)
    actions.push({
      kind: 'add-new-project',
      ...(issueProjectId === null ? {} : { issueProjectId }),
    });
  return { ...outcome, message, actions };
}

async function planFoundIssue(
  issue: IssueTrackerIssueSummary,
  lookedUpProjectId: string | null,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
  origin?: HomeLinkOrigin,
): Promise<HomeLinkOutcome> {
  const { providerId } = issue;
  const identifier = issue.identifier.toUpperCase();
  const selected = context.projects.find(
    (project) => project.id === context.workspaceId,
  );
  const explicitProject =
    context.workspaceSelectionExplicit && selected?.type !== 'cowork'
      ? selected
      : undefined;

  async function withIssueContext(
    pendingResolution: Promise<HomeLinkOutcome>,
    startPoints: HomeLinkStartPoints,
  ): Promise<HomeLinkOutcome> {
    const resolution = await pendingResolution;
    if (resolution.status !== 'ready') return resolution;
    const { plan } = resolution;
    const keepsIssue = origin?.keepsIssue === true;
    if (plan.kind === 'create-project')
      return {
        ...resolution,
        plan: {
          ...plan,
          issueContext: issueContextOf(issue),
          startPoints,
          ...(context.choices ? { choices: context.choices } : {}),
          ...issueSiteToName(issue, origin, keepsIssue),
          ...(origin ? { origin } : {}),
        },
      };
    const withLinkedIssue = (isKept: boolean): HomeLinkOutcome => ({
      ...resolution,
      plan: {
        ...plan,
        issueContext: issueContextOf(issue),
        startPoints,
        ...issueSiteToName(issue, origin, isKept),
      },
    });
    if (keepsIssue || plan.workspaceId === lookedUpProjectId)
      return withLinkedIssue(keepsIssue);
    const destination = await lookUpLinkedIssue(
      providerId,
      identifier,
      plan.workspaceId,
      deps,
      { id: issue.id, site: origin?.site },
    );
    if (destination.status !== 'found') return destination.resolution;
    if (!isSameIssue(destination.issue, issue))
      return isOnlyOnLinkSite(issue, destination.issue, origin)
        ? withLinkedIssue(true)
        : planIssueOfProject(
            destination.issue,
            plan.workspaceId,
            context,
            deps,
            origin,
          );
    return {
      ...resolution,
      plan: {
        ...plan,
        branchTarget:
          plan.branchTarget.kind === 'issue'
            ? issueBranchOf(destination.issue)
            : plan.branchTarget,
        issueContext: issueContextOf(destination.issue),
        startPoints,
        ...issueSiteToName(destination.issue, origin, false),
      },
    };
  }

  let links = linkedRepositoriesOf(issue);
  const decision = context.choices?.project;
  if (
    explicitProject &&
    decision?.kind === 'use-project' &&
    decision.projectId === explicitProject.id &&
    decision.leavesLinks
  ) {
    const read = await readRepository(explicitProject, deps);
    if ('failed' in read) return unreadableSelection(explicitProject);
    links = links.filter((link) => link.repositoryKey === read.key);
  }
  const startPoints = issueStartPoints(issue, links);
  const linked = startPoints.filter((startPoint) => startPoint.isLinked);
  const chosen = chosenHomeLinkStartPoint(
    context.choices,
    issueKeyOf(issue),
    startPoints,
  );
  if (!chosen && linked.length > 1) {
    return blocked(
      `${identifier} links to more than one ${linked.filter(({ pending }) => pending.kind === 'pr').length > 1 ? 'pull request' : 'repository'}. Choose which to use.`,
      linked.map((startPoint): HomeLinkAction => ({
        kind: 'choose-attachment',
        issueKey: issueKeyOf(issue),
        key: startPoint.key,
        label: linkedStartPointLabel(startPoint),
      })),
    );
  }
  const start = chosen ?? linked[0] ?? startPoints[0];
  const offered = startPointsToOffer(
    issue,
    startPoints,
    start,
    explicitProject !== undefined,
  );
  if (start.repository) {
    return withIssueContext(
      offerWaysOut(
        resolveRepositoryDestination(
          start.repository,
          start.pending,
          context,
          deps,
        ),
        explicitProject,
        lookedUpProjectId,
        start,
      ),
      offered,
    );
  }
  if (explicitProject) {
    return withIssueContext(
      readyForProject(explicitProject, start.pending, deps),
      offered,
    );
  }
  const taskProjects = context.projects.filter(
    (project) => project.type !== 'cowork',
  );
  await loadOrganizationIssueTrackers(taskProjects);
  const trackedBy = projectsUsingIssueTracker(taskProjects, issue);
  if (trackedBy.length > 0) {
    return blocked(
      trackedBy.length === 1
        ? `${projectName(trackedBy[0])} uses ${issueTrackerLabel(providerId)}. Use it for ${identifier}, or choose another project.`
        : `Choose a project for ${identifier}. These projects use ${issueTrackerLabel(providerId)}.`,
      [...projectChoiceActions(trackedBy), { kind: 'choose-project' }],
    );
  }
  return blocked(
    `Choose a project for ${identifier}. Its links don’t identify one repository.`,
    [{ kind: 'choose-project' }],
  );
}

export function ambiguousHomeLinkResolution(
  selection: Extract<HomeLinkSelection, { kind: 'ambiguous' }>,
): HomeLinkResolution {
  return blocked(
    selection.incomplete
      ? selection.references.length === 0
        ? 'This draft is too long to check for links. Shorten it or dismiss this suggestion.'
        : 'This draft has more links than can be checked. Choose one or dismiss this suggestion.'
      : 'This message has more than one link. Choose which to use for the worktree.',
    selection.references.map((reference): HomeLinkAction => ({
      kind: 'choose-reference',
      key: reference.key,
      label: describeHomeLinkReference(reference),
    })),
  );
}

export async function resolveHomeLink(
  selection: HomeLinkSelection,
  context: HomeLinkResolveContext,
  deps: HomeLinkResolveDeps,
): Promise<HomeLinkResolution> {
  if (selection.kind === 'none') {
    return blocked('No link to use.');
  }
  if (selection.kind === 'ambiguous') {
    return ambiguousHomeLinkResolution(selection);
  }
  const { reference } = selection;
  switch (reference.kind) {
    case 'repository':
      return resolveRepositoryDestination(
        reference,
        { kind: 'default-branch' },
        context,
        deps,
      );
    case 'pr':
      return resolveRepositoryDestination(
        reference,
        { kind: 'pr', number: reference.number, url: reference.url },
        context,
        deps,
      );
    case 'issue': {
      const choices = homeLinkChoicesFor(context.choices, selection.key);
      const issueContext = { ...context, choices };
      const issueProjectId = issueProjectIdOf(issueContext);
      const selected = selection.bareIdentifier
        ? context.projects.find((project) => project.id === issueProjectId)
        : undefined;
      if (selected) await loadOrganizationIssueTrackers([selected], 'none');
      context.onIssueTrackerChecked?.();
      if (selected && isProjectIssueTrackerUndecided(selected.id))
        return blocked(
          `Couldn’t check which issue tracker ${projectName(selected)} uses.`,
          [{ kind: 'retry' }, { kind: 'choose-project' }],
        );
      const chosen = issueTrackerOf(selected);
      if (selection.bareIdentifier && chosen === null && isJiraOffered())
        return resolveUnchosenIssueKey(
          reference.identifier,
          issueContext,
          deps,
        );
      const linkedTo = reference.providerId ?? LINEAR_ISSUE_TRACKER.id;
      return resolveIssueDestination(
        chosen?.providerId ?? linkedTo,
        reference.identifier,
        chosen
          ? { site: chosen.site }
          : {
              site: reference.site,
              onlySite:
                linkedTo !== LINEAR_ISSUE_TRACKER.id ||
                isOneSitesIssue(reference),
            },
        chosen !== null,
        issueContext,
        deps,
      );
    }
  }
}

function describeBranchTarget(target: HomeBranchTarget): string {
  switch (target.kind) {
    case 'pr':
      return `PR #${target.number} (${target.headRefName})`;
    case 'issue':
      return `${target.identifier} (${target.branchName})`;
    case 'branch':
      return target.branchName;
    case 'worktree':
    case 'new-worktree':
      return 'the default branch';
  }
}

function describePending(pending: HomeLinkPendingBranch): string {
  switch (pending.kind) {
    case 'default-branch':
      return 'the default branch';
    case 'pr':
      return `PR #${pending.number}`;
    case 'issue':
      return `${pending.identifier} (${pending.branchName})`;
  }
}

function describeIssueSite({
  issueFrom,
}: Pick<HomeLinkPlan, 'issueFrom'>): string[] {
  if (!issueFrom || !isJiraOffered()) return [];
  const { identifier, site, linkSite } = issueFrom;
  return [
    `Uses ${identifier} from ${site}.`,
    ...(linkSite ? [`The link names ${linkSite}.`] : []),
  ];
}

export function describeHomeLinkPlan(plan: HomeLinkPlan): {
  label: string;
  detail?: string;
} {
  const siteDetail = describeIssueSite(plan);
  if (plan.kind === 'existing-project') {
    return {
      label: `New worktree on ${describeBranchTarget(plan.branchTarget)} in ${plan.workspaceName}`,
      ...(siteDetail.length > 0 ? { detail: siteDetail.join(' ') } : {}),
    };
  }
  const repoLabel = `${plan.repository.owner}/${plan.repository.repo}`;
  const adds = `Adds ${repoLabel} as a Personal project${
    plan.repository.isArchived ? ' (archived repository)' : ''
  }${plan.pending.kind === 'pr' ? '. Validates the PR after checkout before creating the worktree.' : ''}`;
  return {
    label: `New worktree on ${describePending(plan.pending)} in ${repoLabel}`,
    detail:
      siteDetail.length > 0
        ? [adds.endsWith('.') ? adds : `${adds}.`, ...siteDetail].join(' ')
        : adds,
  };
}

export interface HomeLinkMaterializeDeps extends HomeLinkResolveDeps {
  getProjects: () => readonly SidebarItem[];
  canCreatePersonalProject: () => boolean;
  getDefaultCloneDirectory: () => Promise<string>;
  probeCloneDestination: (request: {
    remoteUrl: string;
    destinationDir: string;
  }) => Promise<ProbeCloneDestinationResponse>;
  addLocalRepo: (repoPath: string) => Promise<string | null>;
  addRemoteRepo: (
    remoteUrl: string,
    destinationDir: string,
    jobId: string,
  ) => Promise<string | null>;
  listBranches: (workspaceId: string) => Promise<BranchEntry[]>;
  createJobId: () => string;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  cancelCloneJob?: (jobId: string) => Promise<void>;
  getOtherScopeProjects?: () => readonly SidebarItem[];
}

export type HomeLinkMaterializeResult =
  | {
      ok: true;
      workspaceId: string;
      branchTarget: HomeBranchTarget;
      branches: BranchEntry[];
      issueContext?: HomeLinkIssueContext;
    }
  | {
      ok: false;
      message: string;
      retryable: boolean;
      githubAuthFailure?: true;
      connectIssueTracker?: string;
      needsChoice?: true;
      actions?: HomeLinkAction[];
    };

const repositoriesBeingAdded = new Set<string>();

async function finishWithProject(
  project: SidebarItem,
  pending: HomeLinkPendingBranch,
  deps: HomeLinkMaterializeDeps,
  createdNow: boolean,
): Promise<HomeLinkMaterializeResult> {
  const result = await branchTargetForExistingProject(project, pending, deps);
  if (deps.signal?.aborted)
    return {
      ok: false,
      message: createdNow
        ? `Worktree creation cancelled. ${projectName(project)} remains available as a project.`
        : 'Worktree creation cancelled.',
      retryable: true,
    };
  if (!result.ok) {
    return {
      ok: false,
      message: createdNow
        ? `Added ${projectName(project)} as a project, but couldn’t open ${describePending(pending)}: ${result.message}`
        : result.message,
      retryable: true,
    };
  }
  let branches: BranchEntry[] = [];
  if (result.branchTarget.kind === 'issue') {
    try {
      branches = await deps.listBranches(project.id);
    } catch {
      branches = [];
    }
  }
  return {
    ok: true,
    workspaceId: project.id,
    branchTarget: result.branchTarget,
    branches,
  };
}

const ACTIONS_WITHOUT_A_CHOICE: ReadonlySet<HomeLinkAction['kind']> = new Set([
  'retry',
  'connect-github',
  'sign-in-github',
  'connect-issue-tracker',
]);

function blockedMaterialize(block: HomeLinkBlock): HomeLinkMaterializeResult {
  const connect = block.actions.find(
    (action) => action.kind === 'connect-issue-tracker',
  );
  const needsChoice = block.actions.some(
    (action) => !ACTIONS_WITHOUT_A_CHOICE.has(action.kind),
  );
  return {
    ok: false,
    message: block.message,
    retryable: block.actions.some((action) => action.kind === 'retry'),
    actions: block.actions,
    ...(connect ? { connectIssueTracker: connect.providerId } : {}),
    ...(needsChoice ? { needsChoice } : {}),
  };
}

async function finishWithExistingProject(
  project: SidebarItem,
  plan: Extract<HomeLinkPlan, { kind: 'create-project' }>,
  deps: HomeLinkMaterializeDeps,
): Promise<HomeLinkMaterializeResult> {
  const { pending, issueContext, origin } = plan;
  if (!issueContext) return finishWithProject(project, pending, deps, false);
  const keepIssue = async (): Promise<HomeLinkMaterializeResult> => {
    const kept = await finishWithProject(project, pending, deps, false);
    return kept.ok ? { ...kept, issueContext } : kept;
  };
  if (origin?.keepsIssue) return keepIssue();
  const lookup = await lookUpLinkedIssue(
    issueContext.providerId,
    issueContext.identifier.toUpperCase(),
    project.id,
    deps,
    { id: issueContext.id, site: origin?.site },
  );
  if (lookup.status !== 'found') return blockedMaterialize(lookup.resolution);
  if (!isSameIssue(lookup.issue, issueContext)) {
    if (isOnlyOnLinkSite(issueContext, lookup.issue, origin))
      return keepIssue();
    const resolution = await planIssueOfProject(
      lookup.issue,
      project.id,
      {
        workspaceId: project.id,
        workspaceSelectionExplicit: false,
        projects: [project],
        otherScopeProjects: [],
        canCreatePersonalProject: false,
        choices: plan.choices,
      },
      deps,
      origin,
    );
    if (resolution.status === 'blocked') return blockedMaterialize(resolution);
    const replanned = await materializeHomeLinkPlan(resolution.plan, deps);
    return replanned.ok
      ? { ...replanned, issueContext: resolution.plan.issueContext }
      : replanned;
  }
  const result = await finishWithProject(
    project,
    pending.kind === 'issue' ? issueBranchOf(lookup.issue) : pending,
    deps,
    false,
  );
  return result.ok
    ? { ...result, issueContext: issueContextOf(lookup.issue) }
    : result;
}

export async function materializeHomeLinkPlan(
  plan: HomeLinkPlan,
  deps: HomeLinkMaterializeDeps,
): Promise<HomeLinkMaterializeResult> {
  if (deps.signal?.aborted)
    return {
      ok: false,
      message: 'Worktree creation cancelled.',
      retryable: true,
    };
  if (plan.kind === 'existing-project') {
    const project = deps
      .getProjects()
      .find((candidate) => candidate.id === plan.workspaceId);
    if (!project) {
      return {
        ok: false,
        message: `${plan.workspaceName} is no longer available. Review the link and try again.`,
        retryable: false,
      };
    }
    const repoPath = workspaceRepoPathForCreateFrom(project);
    const read = plan.repositoryKey
      ? await readRepository(project, deps)
      : null;
    if (read && 'failed' in read)
      return blockedMaterialize(unreadableRepository(project));
    if (
      (plan.repoPath && plan.repoPath !== repoPath) ||
      (read && read.key !== plan.repositoryKey)
    ) {
      return {
        ok: false,
        message:
          'The project’s repository changed. Review the link and try again.',
        retryable: true,
      };
    }
    if (plan.branchTarget.kind === 'pr') {
      return finishWithProject(
        project,
        {
          kind: 'pr',
          number: plan.branchTarget.number,
          url: plan.branchTarget.url,
        },
        deps,
        false,
      );
    }
    let branches: BranchEntry[] = [];
    if (plan.branchTarget.kind === 'issue') {
      try {
        branches = await deps.listBranches(project.id);
      } catch {
        branches = [];
      }
    }
    return {
      ok: true,
      workspaceId: project.id,
      branchTarget: plan.branchTarget,
      branches,
    };
  }

  const { repository, pending } = plan;
  const repoLabel = `${repository.owner}/${repository.repo}`;
  const recheck = await findProjectsForRepository(
    deps.getProjects(),
    repository.repositoryKey,
    deps,
  );
  const elsewhere = await findProjectsForRepository(
    deps.getOtherScopeProjects?.() ?? [],
    repository.repositoryKey,
    deps,
  );
  if (deps.signal?.aborted)
    return {
      ok: false,
      message: 'Worktree creation cancelled.',
      retryable: true,
    };
  if (elsewhere.matches.length > 0 || elsewhere.unknown)
    return {
      ok: false,
      message:
        'Review projects in the other context before adding this repository.',
      retryable: true,
    };
  if (recheck.matches.length === 1) {
    return finishWithExistingProject(recheck.matches[0], plan, deps);
  }
  if (recheck.matches.length > 1) {
    return {
      ok: false,
      message: `${repoLabel} is in more than one project. Choose one.`,
      retryable: false,
    };
  }
  if (recheck.unknown) {
    return {
      ok: false,
      message: `Couldn’t read every project’s repository, so adding ${repoLabel} might duplicate a project.`,
      retryable: true,
    };
  }
  if (!deps.canCreatePersonalProject()) {
    return {
      ok: false,
      message: `Switch to Personal to add ${repoLabel} as a project.`,
      retryable: false,
    };
  }
  if (repositoriesBeingAdded.has(repository.repositoryKey)) {
    return {
      ok: false,
      message: `${repoLabel} is already being added.`,
      retryable: false,
    };
  }

  repositoriesBeingAdded.add(repository.repositoryKey);
  let workspaceId: string | null;
  try {
    const destinationDir = await deps.getDefaultCloneDirectory();
    const probe = await deps.probeCloneDestination({
      remoteUrl: repository.cloneUrl,
      destinationDir,
    });
    if (deps.signal?.aborted)
      return {
        ok: false,
        message: 'Worktree creation cancelled.',
        retryable: true,
      };
    const latest = await findProjectsForRepository(
      deps.getProjects(),
      repository.repositoryKey,
      deps,
    );
    if (latest.matches.length === 1)
      return await finishWithExistingProject(latest.matches[0], plan, deps);
    if (latest.unknown || latest.matches.length > 1)
      return {
        ok: false,
        message: 'The project list changed. Review the link and try again.',
        retryable: true,
      };
    const otherScope = await findProjectsForRepository(
      deps.getOtherScopeProjects?.() ?? [],
      repository.repositoryKey,
      deps,
    );
    if (otherScope.unknown || otherScope.matches.length > 0)
      return {
        ok: false,
        message:
          'The repository may already have a project in another context. Review the link and try again.',
        retryable: true,
      };
    if (deps.signal?.aborted || !deps.canCreatePersonalProject())
      return {
        ok: false,
        message:
          'Worktree creation stopped. Review the selected context and try again.',
        retryable: true,
      };
    if (probe.reusablePath) {
      deps.onProgress?.(`Adding ${repoLabel}…`);
      workspaceId = await deps.addLocalRepo(probe.reusablePath);
    } else {
      deps.onProgress?.(`Cloning ${repoLabel}…`);
      const jobId = deps.createJobId();
      const cancel = (): void => {
        void deps.cancelCloneJob?.(jobId).catch((): undefined => undefined);
      };
      deps.signal?.addEventListener('abort', cancel, { once: true });
      try {
        workspaceId = await deps.addRemoteRepo(
          repository.cloneUrl,
          destinationDir,
          jobId,
        );
      } finally {
        deps.signal?.removeEventListener('abort', cancel);
      }
    }
  } catch (error: unknown) {
    return {
      ok: false,
      message: `Couldn’t add ${repoLabel}: ${extractIpcErrorMessage(error)}`,
      retryable: true,
      ...(extractIpcErrorName(error) === 'GitHubAuthFailureError'
        ? { githubAuthFailure: true as const }
        : {}),
    };
  } finally {
    repositoriesBeingAdded.delete(repository.repositoryKey);
  }

  const project = workspaceId
    ? deps.getProjects().find((candidate) => candidate.id === workspaceId)
    : undefined;
  if (!project) {
    return {
      ok: false,
      message: `Added ${repoLabel}, but couldn’t open the new project. Try again.`,
      retryable: true,
    };
  }
  if (deps.signal?.aborted)
    return {
      ok: false,
      message: `Worktree creation cancelled. ${projectName(project)} remains available as a project.`,
      retryable: true,
    };
  if (pending.kind === 'pr') {
    deps.onProgress?.(`Opening PR #${pending.number}…`);
  }
  return finishWithProject(project, pending, deps, true);
}
