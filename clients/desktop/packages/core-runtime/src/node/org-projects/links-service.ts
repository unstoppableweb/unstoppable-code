import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename as fsRename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
  CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
  type CoreOrgProjectCatalogSnapshot,
  type CoreOrgProjectLinksDecideResult,
  type CoreOrgProjectLinksListResult,
  type CoreWorkspaceContextSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  isOrgProjectPlaceholder,
  type OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { normalizeRemoteUrl } from '@canopy/protocol/repository-remote-url';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { createFreshCoalescer } from '../coalesce-fresh';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from '../git/repository-reads';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { normalizeCoreWorkspaceActivitySectionOrder } from '../workspace/core-workspace-projection';
import { w5CoreWorkspaceManifestRead } from '../workspace/core-workspace-w5-reads';
import type { DaemonWorkspaceContextStore } from '../workspace/daemon-workspace-context';

/*
 * CAN-10302: the device-private links between an organization's catalog
 * projects and the member's Personal checkouts of the same repository, moved
 * from Electron main to the core daemon. The daemon reads its own catalog, the
 * W5 workspace records and each Personal repository's origin, and is the one
 * writer of `org-project-links.json` (the member's dismissed links).
 */

/** Device-private only: excluded from cloud, Portal and telemetry contracts. */
export interface OrgProjectRelationship {
  readonly projectId: string;
  readonly personalWorkspaceId: string;
}

export interface PersonalRepository {
  readonly id: string;
  readonly type: string;
  /** Any present owner, organization or malformed, is not Personal. */
  readonly owner?: { readonly type?: string } | undefined;
  readonly remoteUrl: string | null;
}

/** Device-only comparison. No filesystem, provider lookup, telemetry or catalog mutation. */
export function computeRelationships(
  allProjects: readonly OrgProjectSummary[],
  sidebarItems: readonly PersonalRepository[],
): OrgProjectRelationship[] {
  // A multi-repository project (CAN-3532) is a member's converted multi-repo
  // project. It copies organization repositories, so it is never what one
  // checkout of them belongs to.
  const catalog = allProjects.filter(
    (project): boolean => project.topology !== 'multi-repo',
  );
  const relationships: OrgProjectRelationship[] = [];
  for (const item of sidebarItems) {
    if (
      item.type === 'single-repo' &&
      item.owner?.type === undefined &&
      item.remoteUrl
    ) {
      const remote = normalizeRemoteUrl(item.remoteUrl, true);
      if (remote === null) continue;
      const aliases = catalog.filter((project): boolean => {
        const repository = project.repository;
        if (repository === null || (repository.provider === 'github') === false)
          return false;
        const identity = normalizeRemoteUrl(
          `https://${repository.host}/${repository.owner}/${repository.name}`,
          true,
        );
        return identity === remote;
      });
      const verified = aliases.filter(
        (project): boolean =>
          project.repository?.verification === 'VERIFIED' &&
          Boolean(project.repository.providerRepoId),
      );
      const ids = new Set(
        verified.map(
          (project): string | null | undefined =>
            project.repository?.providerRepoId,
        ),
      );
      if (ids.size > 1) continue;
      // A verified alias resolves the immutable identity. Other verified
      // catalog definitions of that identity can use its renamed alias.
      // Name-only fallback has no such evidence and must be unambiguous.
      const verifiedId = verified[0]?.repository?.providerRepoId;
      const host = remote.split('/')[0];
      const candidates =
        verified.length > 0
          ? catalog.filter(
              (project): boolean =>
                project.repository?.provider === 'github' &&
                project.repository.host.toLowerCase() === host &&
                project.repository.verification === 'VERIFIED' &&
                project.repository.providerRepoId === verifiedId,
            )
          : aliases.length === 1
            ? aliases
            : [];
      for (const project of candidates) {
        if (project.state === 'ACTIVE' && project.capabilities.use)
          relationships.push({
            projectId: project.id,
            personalWorkspaceId: item.id,
          });
      }
    }
  }
  return relationships;
}

export interface OrgProjectLinksFile {
  version: 1;
  byAccount: Record<string, Record<string, 'dismissed'>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    (value === null) === false &&
    Array.isArray(value) === false
  );
}

export function normalizeOrgProjectLinks(value: unknown): OrgProjectLinksFile {
  const byAccount: OrgProjectLinksFile['byAccount'] = {};
  if (isRecord(value) && value.version === 1 && isRecord(value.byAccount)) {
    for (const [accountId, entries] of Object.entries(value.byAccount)) {
      if (
        /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(accountId) === false ||
        ['__proto__', 'constructor', 'prototype'].includes(accountId) ||
        isRecord(entries) === false
      )
        continue;
      const decisions: Record<string, 'dismissed'> = {};
      for (const [key, decision] of Object.entries(entries)) {
        if (
          /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(key) &&
          decision === 'dismissed'
        )
          decisions[key] = 'dismissed';
      }
      if (Object.keys(decisions).length > 0) byAccount[accountId] = decisions;
    }
  }
  return { version: 1, byAccount };
}

/** A workspace record the links read: its id, type, path and owner. */
export interface OrgProjectLinksWorkspace {
  readonly id: string;
  readonly type: string;
  /** A single-repository workspace's absolute repository path. */
  readonly repoPath?: string;
  /** Undefined is Personal; `malformed` is neither Personal nor an organization's. */
  readonly owner?:
    | {
        readonly type: 'organization';
        readonly organizationId: string;
        readonly projectId: string;
      }
    | { readonly type: 'malformed' };
}

/**
 * The workspaces the sidebar lists, read from the W5 record images as Electron
 * main's sidebar read keeps them: an unreadable manifest, or a single-repo
 * workspace without an absolute repository path, is left out. Rejects when
 * the index is unreadable.
 */
export function createW5OrgProjectLinksWorkspaces(
  dataRoot: string,
): () => Promise<readonly OrgProjectLinksWorkspace[]> {
  const readers = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const index = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifests = readers.manifest();
  return async () => {
    const snapshot = await index.readStored();
    if (snapshot.authority === 'unreadable')
      throw new Error('Workspace index unreadable');
    const listed = await Promise.all(
      // The sidebar's order, so the first link for a project is the checkout
      // the sidebar shows first (Dismiss acts on the first).
      [...snapshot.entries]
        .sort((left, right) => left.order - right.order)
        .map(async (entry): Promise<OrgProjectLinksWorkspace | null> => {
          const read = await manifests.read(entry.id).catch(() => null);
          if (read === null || read.authority === 'unreadable') return null;
          const manifest = w5CoreWorkspaceManifestRead(read);
          if (
            entry.type === 'single-repo' &&
            (!manifest.repoPath || !isAbsolute(manifest.repoPath))
          )
            return null;
          const owner =
            read.authority === 'ok'
              ? classifyPersistedWorkspaceOwner(read.document.owner)
              : ({ kind: 'personal' } as const);
          return {
            id: entry.id,
            type: entry.type,
            ...(entry.type === 'single-repo' &&
              manifest.repoPath !== undefined && {
                repoPath: manifest.repoPath,
              }),
            ...(owner.kind === 'organization' && {
              owner: {
                type: 'organization',
                organizationId: owner.owner.organizationId,
                projectId: owner.owner.projectId,
              },
            }),
            ...(owner.kind === 'malformed' && {
              owner: { type: 'malformed' },
            }),
          };
        }),
    );
    return listed.flatMap((workspace) => (workspace ? [workspace] : []));
  };
}

/** Electron main's `getRemoteUrlStrict`: no origin is null, any other failure rejects. */
export async function readStrictOriginUrl(
  git: Pick<GitRepositoryReader, 'read'>,
  repoPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const invocation = (): {
    signal: AbortSignal;
    environment: undefined;
  } => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return {
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      environment: undefined,
    };
  };
  try {
    const url = (
      await git.read({ kind: 'origin-url' }, repoPath, invocation())
    ).split('\n')[0];
    return url?.trim() || null;
  } catch (error) {
    // `git remote get-url` exits 2 for an unknown remote. Any other failure
    // (a timeout, a signal, an unreadable folder) doesn't establish absence.
    if (
      !(error instanceof GitRepositoryReadError) ||
      error.code !== 'exit_status' ||
      error.exitCode !== 2
    )
      throw error;
    const remotes = (
      await git.read({ kind: 'remote-names' }, repoPath, invocation())
    )
      .split('\n')
      .map((name) => name.trim());
    if (!remotes.includes('origin')) return null;
    throw error;
  }
}

export interface OrgProjectLinksDeps {
  readonly context: Pick<
    DaemonWorkspaceContextStore,
    'get' | 'set' | 'accountId' | 'organizationProjectsAvailable'
  >;
  /** The daemon catalog's snapshot for a context, without fetching. */
  readonly peekCatalog: (
    context: WorkspaceContext,
  ) => CoreOrgProjectCatalogSnapshot | null;
  /** Every listed workspace, as the sidebar lists them; rejects when unreadable. */
  readonly workspaces: () => Promise<readonly OrgProjectLinksWorkspace[]>;
  /** `origin`'s URL: null when the repository has no origin, else rejects. */
  readonly readOriginUrl: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  /** `<data>/org-project-links.json`. */
  readonly linksFile: string;
  readonly rename?: RenameReplacingOptions;
}

type Resolution =
  | {
      status: 'resolved';
      guard: Guard;
      accountId: string;
      workspaces: readonly OrgProjectLinksWorkspace[];
      relationships: OrgProjectRelationship[];
    }
  | Exclude<CoreOrgProjectLinksListResult, { status: 'resolved' }>;

interface Guard {
  readonly epoch: number;
  readonly organizationId: string;
  readonly revision: number;
  readonly accountId: string;
}

export interface OrgProjectLinksService {
  list(params: {
    organizationId?: string;
    includeDismissed?: boolean;
  }): Promise<CoreOrgProjectLinksListResult>;
  decide(
    request: {
      projectId: string;
      personalWorkspaceId: string;
      decision: 'dismiss' | 'view';
    },
    signal?: AbortSignal,
  ): Promise<CoreOrgProjectLinksDecideResult>;
}

function notAvailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'Project not available',
    retry: { kind: 'never' },
  });
}

export function createOrgProjectLinksService(
  deps: OrgProjectLinksDeps,
): OrgProjectLinksService {
  const coalesce = createFreshCoalescer<Resolution>();
  let writes: Promise<void> = Promise.resolve();

  async function current(guard: Guard): Promise<boolean> {
    if (!deps.context.organizationProjectsAvailable()) return false;
    const state: CoreWorkspaceContextSnapshot = await deps.context.get();
    return (
      deps.context.accountId() === guard.accountId &&
      state.accountEpoch === guard.epoch &&
      state.revision === guard.revision &&
      state.organizations.some(
        (organization): boolean => organization.id === guard.organizationId,
      )
    );
  }

  async function read(
    organizationId: string,
    signal?: AbortSignal,
  ): Promise<Resolution> {
    if (!deps.context.organizationProjectsAvailable())
      return { status: 'ineligible' };
    const state = await deps.context.get();
    // Epoch 0: main hasn't synced the account since the daemon started, so the
    // empty membership list isn't an answer yet.
    if (state.accountEpoch === 0)
      return { status: 'unknown', reason: 'catalog-unavailable' };
    // Membership, not role: the match is computed on this device from this
    // device's inventory, so it can only ever be the viewer's own. Nothing
    // here reaches an admin-facing surface or the cloud.
    if (
      !state.organizations.some(
        (organization): boolean => organization.id === organizationId,
      )
    )
      return { status: 'ineligible' };
    const accountId = deps.context.accountId();
    if (accountId === null || accountId.length === 0)
      return { status: 'unknown', reason: 'credentials-unavailable' };
    const guard: Guard = {
      epoch: state.accountEpoch,
      organizationId,
      revision: state.revision,
      accountId,
    };
    const snapshot = deps.peekCatalog({ kind: 'organization', organizationId });
    if (
      snapshot === null ||
      snapshot.stale ||
      snapshot.error === 'unavailable' ||
      snapshot.error === 'access-changed' ||
      snapshot.context !== `org:${organizationId}`
    )
      return { status: 'unknown', reason: 'catalog-unavailable' };
    if (!(await current(guard)))
      return { status: 'unknown', reason: 'context-changed' };
    let workspaces: readonly OrgProjectLinksWorkspace[];
    try {
      workspaces = await deps.workspaces();
    } catch {
      return { status: 'unknown', reason: 'inventory-unavailable' };
    }
    const repositories: PersonalRepository[] = [];
    for (const workspace of workspaces) {
      if (workspace.type !== 'single-repo' || workspace.owner !== undefined)
        continue;
      if (workspace.repoPath === undefined) continue;
      let remoteUrl: string | null;
      try {
        remoteUrl = await deps.readOriginUrl(workspace.repoPath, signal);
      } catch {
        return { status: 'unknown', reason: 'remote-unavailable' };
      }
      repositories.push({ id: workspace.id, type: workspace.type, remoteUrl });
    }
    if (!(await current(guard)))
      return { status: 'unknown', reason: 'context-changed' };
    const catalog = snapshot.projects.filter(
      (project): boolean =>
        project.organizationId === organizationId &&
        isOrgProjectPlaceholder(project),
    );
    return {
      status: 'resolved',
      guard,
      accountId,
      workspaces,
      relationships: computeRelationships(catalog, repositories),
    };
  }

  /**
   * Concurrent resolutions for one organization share a run, and every caller
   * still gets one that started after its request: a burst of workflow checks
   * reads every workspace and asks Git for each origin once.
   */
  function resolve(organizationId: string): Promise<Resolution> {
    return coalesce(organizationId, () => read(organizationId));
  }

  async function readFileDecisions(): Promise<OrgProjectLinksFile> {
    try {
      return normalizeOrgProjectLinks(
        JSON.parse(await readFile(deps.linksFile, 'utf8')),
      );
    } catch {
      return { version: 1, byAccount: {} };
    }
  }

  function dismiss(
    accountId: string,
    projectId: string,
    personalWorkspaceId: string,
    /** Runs in the write queue before each rename attempt; throws to skip the write. */
    confirm: () => Promise<void>,
  ): Promise<void> {
    const operation = writes.then(async (): Promise<void> => {
      const file = await readFileDecisions();
      const next = normalizeOrgProjectLinks({
        version: 1,
        byAccount: {
          ...file.byAccount,
          [accountId]: {
            ...file.byAccount[accountId],
            [`${projectId}:${personalWorkspaceId}`]: 'dismissed',
          },
        },
      });
      await mkdir(dirname(deps.linksFile), { recursive: true });
      const temp = `${deps.linksFile}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
        const options = deps.rename ?? { platform: null };
        const renameOnce = options.rename ?? fsRename;
        await renameReplacing(temp, deps.linksFile, {
          ...options,
          // Before every attempt, after the file I/O above and any Windows
          // retry backoff, so a cancellation or a context change still skips
          // the write; the catch removes the staged file.
          rename: async (from: string, to: string): Promise<void> => {
            await confirm();
            await renameOnce(from, to);
          },
        });
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw error;
      }
    });
    writes = operation.catch((): void => {});
    return operation;
  }

  return {
    async list({ organizationId, includeDismissed }) {
      let organization = organizationId ?? null;
      if (organization === null) {
        const { context, accountEpoch } = await deps.context.get();
        // Before main's first account sync the selection isn't an answer yet.
        if (accountEpoch === 0)
          return { status: 'unknown', reason: 'catalog-unavailable' };
        if (context.kind !== 'organization') return { status: 'ineligible' };
        organization = context.organizationId;
      }
      const result = await resolve(organization);
      if (result.status !== 'resolved') return result;
      if (includeDismissed === true)
        return { status: 'resolved', links: result.relationships };
      const decisions = await readFileDecisions();
      if (!(await current(result.guard)))
        return { status: 'unknown', reason: 'context-changed' };
      const dismissed = decisions.byAccount[result.accountId] ?? {};
      return {
        status: 'resolved',
        links: result.relationships.filter(
          (relationship): boolean =>
            dismissed[
              `${relationship.projectId}:${relationship.personalWorkspaceId}`
            ] === undefined,
        ),
      };
    },
    async decide(request, signal) {
      // One snapshot binds the decision: the organization, account, epoch
      // and revision it was made in. A resolution read after any of them
      // changed is refused, so a view never re-selects an organization the
      // member left and a dismissal never lands under another account.
      const start = await deps.context.get();
      const startAccount = deps.context.accountId();
      // Its own run, not the shared one, so this request's cancellation
      // reaches its Git reads without failing another caller's list.
      const result =
        start.context.kind === 'organization'
          ? await read(start.context.organizationId, signal)
          : ({ status: 'ineligible' } as const);
      if (
        result.status !== 'resolved' ||
        result.guard.epoch !== start.accountEpoch ||
        result.guard.revision !== start.revision ||
        result.accountId !== startAccount ||
        !result.relationships.some(
          (relationship): boolean =>
            relationship.projectId === request.projectId &&
            relationship.personalWorkspaceId === request.personalWorkspaceId,
        ) ||
        !(await current(result.guard))
      )
        throw notAvailable();
      const { guard } = result;
      if (request.decision === 'dismiss') {
        await dismiss(
          result.accountId,
          request.projectId,
          request.personalWorkspaceId,
          async () => {
            if (!(await current(guard))) throw notAvailable();
            signal?.throwIfAborted();
          },
        );
        return null;
      }
      signal?.throwIfAborted();
      await deps.context.set(
        { kind: 'organization', organizationId: result.guard.organizationId },
        result.guard.revision,
      );
      if (!(await current(result.guard))) throw notAvailable();
      const workspaceId =
        result.workspaces.find(
          (workspace): boolean =>
            workspace.owner?.type === 'organization' &&
            workspace.owner.organizationId === result.guard.organizationId &&
            workspace.owner.projectId === request.projectId,
        )?.id ?? null;
      return {
        ok: true,
        organizationId: result.guard.organizationId,
        projectId: request.projectId,
        workspaceId,
      };
    },
  };
}

/** `core.orgProject.links.*` over one daemon-owned links service. */
export function createCoreOrgProjectLinksModule(
  deps: OrgProjectLinksDeps,
): RuntimeModule {
  const service = createOrgProjectLinksService(deps);
  return defineRuntimeModule({
    name: 'core.orgProject.links',
    plane: 'core',
    definitions: {
      queries: CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS,
      instructions: CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.orgProject.links.list': (params) => service.list(params),
      },
      instructions: {
        'core.orgProject.links.decide': (params, context) =>
          service.decide(params, context.signal),
      },
      streams: {},
    },
  });
}
