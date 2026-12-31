import {
  hasCompleteOrgProjectRepositories,
  SHARED_MULTI_REPO_HOSTED_CAPABILITY,
  type OrgProjectRepository,
  type OrgProjectSummary,
  type PreparedSharedMultiRepo,
  type PrepareSharedMultiRepoParams,
} from '@canopy/protocol/org-projects';
import type { CanopyErrorKind } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { holdsOrganizationRepository } from '../org-projects/folder-inspection';
import { computeRelationships } from '../org-projects/relationships';
import { SharedMultiRepoSelectionError } from './org-shared-multi-repo';

/*
 * `core.workspace.sharedMultiRepo.prepare` (CAN-9912 L6): which held
 * organization projects a selection of sidebar projects and organization
 * projects resolves to, and whether this member may create the shared
 * multi-repository definition. Electron main's create coordinator and
 * core-daemon's query both decide it here, over their own ports.
 */

/** One sidebar project, as the selection names it. */
export interface SharedMultiRepoPrepareWorkspace {
  readonly id: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  /** The checkout of a single-repo project; each member of a multi-repo one. */
  readonly repoPaths: readonly string[];
  /** A multi-repo project's own root checkout, when it has one. */
  readonly sourceRepoPath?: string;
  readonly owner?: {
    readonly type: 'organization';
    readonly organizationId: string;
    readonly projectId: string;
  };
}

export interface SharedMultiRepoPrepareAccount {
  /** Undefined when nobody is signed in. */
  readonly accountId: string | undefined;
  readonly organizations: readonly {
    readonly id: string;
    readonly role?: string;
  }[];
  readonly capabilities: readonly string[];
}

export interface SharedMultiRepoPrepareCatalog {
  readonly projects: readonly OrgProjectSummary[];
  readonly stale: boolean;
  readonly error?: unknown;
}

export interface SharedMultiRepoPreparePorts {
  /** The signed-in account; read again before each decision that needs it. */
  account(this: void): Promise<SharedMultiRepoPrepareAccount>;
  /**
   * The sidebar's projects. Rejects with {@link SharedMultiRepoUnreadableError}
   * when the project records cannot be read whole.
   */
  workspaces(this: void): Promise<readonly SharedMultiRepoPrepareWorkspace[]>;
  /** The selected workspace context's organization, if one is selected. */
  selectedOrganizationId(this: void): Promise<string | undefined>;
  /** A forced catalog fetch for one organization, every page merged. */
  refreshCatalog(
    this: void,
    organizationId: string,
  ): Promise<SharedMultiRepoPrepareCatalog>;
  /** The checkout's origin URL; null when it has none; rejects on failure. */
  remoteUrl(this: void, repoPath: string): Promise<string | null>;
  organizationProjectsAvailable(this: void): boolean;
}

/**
 * A refusal that is not about the selection: signed out, not a member, an
 * unreadable sidebar or an unchecked catalog. Its message is the one the
 * renderer shows, in process or over the wire.
 */
export class SharedMultiRepoPrepareRefusal extends Error {
  constructor(
    public readonly kind: Extract<
      CanopyErrorKind,
      'unauthenticated' | 'permission_denied' | 'unavailable'
    >,
    message: string,
  ) {
    super(message);
    this.name = 'SharedMultiRepoPrepareRefusal';
  }
}

/** The sidebar's project records cannot be read whole. */
export class SharedMultiRepoUnreadableError extends SharedMultiRepoPrepareRefusal {
  constructor() {
    super('unavailable', 'Local project identities are unreadable');
    this.name = 'SharedMultiRepoUnreadableError';
  }
}

const SIGNED_OUT = (): SharedMultiRepoPrepareRefusal =>
  new SharedMultiRepoPrepareRefusal(
    'unauthenticated',
    'Sign in to access shared projects',
  );

/**
 * The typed wire error for a prepare refusal, so a remote caller sees the
 * message main showed. Anything else is rethrown unchanged.
 */
export function sharedMultiRepoPrepareWireError(error: unknown): unknown {
  if (error instanceof SharedMultiRepoSelectionError)
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.workspace.sharedMultiRepo.invalidSelection',
        message: error.message,
        details: { reason: error.code },
        retry: { kind: 'never' },
      },
      error,
    );
  if (error instanceof SharedMultiRepoPrepareRefusal)
    return new CanopyOperationError(
      {
        kind: error.kind,
        message: error.message,
        retry:
          error.kind === 'unavailable'
            ? { kind: 'same_request' }
            : { kind: 'never' },
      },
      error,
    );
  return error;
}

function repoIdentity(repository: OrgProjectRepository): string {
  return `${repository.host}/${repository.providerRepoId ?? `${repository.owner}/${repository.name}`}`.toLowerCase();
}

function definitionRepositories(
  project: OrgProjectSummary,
): readonly OrgProjectRepository[] {
  if (project.topology === 'multi-repo') {
    if (!hasCompleteOrgProjectRepositories(project) || !project.repositories)
      throw new SharedMultiRepoSelectionError(
        'stale_selection',
        'The full shared project definition is unavailable',
      );
    return project.repositories;
  }
  if (!project.repository)
    throw new SharedMultiRepoSelectionError(
      'repository_mismatch',
      'A source repository is missing',
    );
  return [project.repository];
}

/** The held projects in one organization's catalog whose repository is at `remoteUrl`. */
function heldProjectsAt(
  projects: readonly OrgProjectSummary[],
  remoteUrl: string,
): OrgProjectSummary[] {
  const matches: OrgProjectSummary[] = [];
  for (const relationship of computeRelationships(projects, [
    { id: 'repository', type: 'single-repo', remoteUrl },
  ])) {
    const project = projects.find(
      (candidate): boolean => candidate.id === relationship.projectId,
    );
    if (project && holdsOrganizationRepository(project)) matches.push(project);
  }
  return matches;
}

/** Signed in, and a member of `organizationId`. */
async function authorize(
  ports: SharedMultiRepoPreparePorts,
  organizationId: string,
): Promise<SharedMultiRepoPrepareAccount> {
  const account = await ports.account();
  if (!account.accountId) throw SIGNED_OUT();
  if (!account.organizations.some((org) => org.id === organizationId))
    throw new SharedMultiRepoPrepareRefusal(
      'permission_denied',
      'Organization access is unavailable',
    );
  return account;
}

export async function prepareSharedMultiRepo(
  ports: SharedMultiRepoPreparePorts,
  params: PrepareSharedMultiRepoParams,
): Promise<PreparedSharedMultiRepo> {
  const signedIn = await ports.account();
  if (!signedIn.accountId) throw SIGNED_OUT();
  const inventory = await ports.workspaces();
  const owners = new Set<string>();
  for (const selection of params.selections) {
    if (selection.kind !== 'workspace') continue;
    const workspace = inventory.find((item) => item.id === selection.id);
    if (!workspace)
      throw new SharedMultiRepoSelectionError(
        'stale_selection',
        'A selected project is unavailable',
      );
    if (workspace.owner?.type === 'organization')
      owners.add(workspace.owner.organizationId);
  }
  if (owners.size > 1)
    throw new SharedMultiRepoSelectionError(
      'cross_organization',
      'Selected projects belong to different organizations',
    );
  const organizationId =
    Array.from(owners)[0] ?? (await ports.selectedOrganizationId());
  if (!organizationId)
    throw new SharedMultiRepoSelectionError(
      'cross_organization',
      'Select an organization for the new shared project',
    );
  await authorize(ports, organizationId);
  const account = await ports.account();
  const membership = account.organizations.find(
    (org) => org.id === organizationId,
  );
  const snapshot = await ports.refreshCatalog(organizationId);
  if (snapshot.stale || snapshot.error)
    throw new SharedMultiRepoPrepareRefusal(
      'unavailable',
      'The organization catalog could not be checked',
    );
  const catalog = snapshot.projects;
  const sources: OrgProjectSummary[] = [];
  const firstSourceIds: string[] = [];
  for (const [index, selection] of Array.from(params.selections.entries())) {
    let projects: OrgProjectSummary[];
    if (selection.kind === 'project') {
      const project = catalog.find((row) => row.id === selection.id);
      if (!project)
        throw new SharedMultiRepoSelectionError(
          'stale_selection',
          'A selected project is unavailable',
        );
      // Individual additions are held single-repository definitions.
      if (index > 0 && !holdsOrganizationRepository(project))
        throw new SharedMultiRepoSelectionError(
          'repository_mismatch',
          'Add a held single-repository project',
        );
      projects = [project];
    } else {
      const workspace = inventory.find((item) => item.id === selection.id);
      if (!workspace || workspace.type === 'cowork')
        throw new SharedMultiRepoSelectionError(
          'repository_mismatch',
          'Select code projects',
        );
      if (workspace.owner?.type === 'organization') {
        const projectId = workspace.owner.projectId;
        const project = catalog.find((row) => row.id === projectId);
        if (!project)
          throw new SharedMultiRepoSelectionError(
            'stale_selection',
            'The source binding is no longer authorized',
          );
        projects = [project];
      } else {
        const paths = [...workspace.repoPaths];
        if (workspace.type === 'multi-repo' && workspace.sourceRepoPath) {
          const rootRemote = await ports.remoteUrl(workspace.sourceRepoPath);
          if (rootRemote) paths.unshift(workspace.sourceRepoPath);
        }
        if (paths.length === 0)
          throw new SharedMultiRepoSelectionError(
            'repository_mismatch',
            'No source repositories were selected',
          );
        projects = [];
        for (const path of paths) {
          const remote = await ports.remoteUrl(path);
          if (!remote)
            throw new SharedMultiRepoSelectionError(
              'repository_mismatch',
              'A selected repository has no supported remote',
            );
          const matches = heldProjectsAt(catalog, remote);
          if (matches.length !== 1)
            throw new SharedMultiRepoSelectionError(
              'repository_mismatch',
              'A repository does not resolve uniquely to a held organization project',
            );
          const project = matches[0];
          if (!project)
            throw new SharedMultiRepoSelectionError(
              'stale_selection',
              'A source repository is unavailable',
            );
          projects.push(project);
        }
      }
    }
    for (const project of projects) {
      if (
        project.organizationId !== organizationId ||
        project.state !== 'ACTIVE' ||
        !project.capabilities.use ||
        project.visibility !== 'organization' ||
        project.kind !== 'CODE' ||
        project.location !== 'LOCAL' ||
        project.purpose !== 'project'
      )
        throw new SharedMultiRepoSelectionError(
          'repository_mismatch',
          'A selected project cannot be shared',
        );
      if (!sources.some((known) => known.id === project.id))
        sources.push(project);
      if (index === 0) firstSourceIds.push(project.id);
    }
  }
  const repositories: OrgProjectRepository[] = [];
  const firstIdentities = new Set<string>();
  for (const source of sources) {
    for (const repository of definitionRepositories(source)) {
      if (firstSourceIds.includes(source.id))
        firstIdentities.add(repoIdentity(repository));
      if (
        !repositories.some(
          (known) => repoIdentity(known) === repoIdentity(repository),
        )
      )
        repositories.push(repository);
    }
  }
  if (
    repositories.length < 1 ||
    repositories.length > 32 ||
    sources.length > 32
  )
    throw new SharedMultiRepoSelectionError(
      'repository_mismatch',
      'Select between 1 and 32 repositories',
    );
  if (
    params.mode === 'add-repositories' &&
    repositories.every((repo) => firstIdentities.has(repoIdentity(repo)))
  )
    throw new SharedMultiRepoSelectionError(
      'repository_mismatch',
      'Select at least one additional repository',
    );
  const suggestion =
    sources.map((project) => project.name).join(' + ') +
    (sources.length === 1 ? ' + repositories' : '');
  let suggestedName = '';
  for (const character of suggestion) {
    if ((suggestedName + character).length > 256) break;
    suggestedName += character;
  }
  return {
    organizationId,
    sourceProjects: sources.map((project) => ({
      projectId: project.id,
      expectedRevision: project.revision,
    })),
    repositories,
    lockedProjectIds: params.mode === 'add-repositories' ? firstSourceIds : [],
    suggestedName,
    canCreate:
      (membership?.role === 'OWNER' || membership?.role === 'ADMIN') &&
      account.capabilities.includes(SHARED_MULTI_REPO_HOSTED_CAPABILITY) &&
      ports.organizationProjectsAvailable(),
  };
}
