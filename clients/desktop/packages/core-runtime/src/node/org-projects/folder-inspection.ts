import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS,
  toWireOrgProjectFolderInspectResult,
  type CoreOrgProjectFolderInspectResult,
} from '@canopy/protocol/canopy-core';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  GitRepositoryReadError,
  type GitRepositoryReader,
} from '../git/repository-reads';
import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '../script/canopy-json-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import { readW5ManifestView } from '../w5/workspace-metadata/manifest-edit';
import { normalizeCoreWorkspaceActivitySectionOrder } from '../workspace/core-workspace-projection';
import { normalizeSuppressedRepoIds } from '../workspace/source-overlay';
import { readOverlaidRepos } from '../workspace/workspace-checkout-reads';
import type { OrgProjectCatalogService } from './catalog-service';
import { readStrictOriginUrl } from './links-service';
import {
  createOrgMemberFolderInspector,
  isInsideOrEqual,
  isQualifiedHostPath,
  type FolderInspectionWorkspace,
  type OrgMemberFolderInspectorDeps,
} from './folder-inspection-policy';

export {
  createOrgMemberFolderInspector,
  holdsOrganizationRepository,
  isQualifiedHostPath,
  resolveMultiRepoRepositories,
  type FolderGitTopLevel,
  type FolderInspectionWorkspace,
  type GitTopLevelProbe,
  type MultiRepoCheckout,
  type MultiRepoRepositoryResolution,
  type OrgMemberFolderInspectionOptions,
  type OrgMemberFolderInspector,
  type OrgMemberFolderInspectorDeps,
  type OrgMemberFolderPlacementOptions,
} from './folder-inspection-policy';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const canonicalPath = (p: string): Promise<string> =>
  realpath(p).catch(() => resolve(p));
const overlaps = (a: string, b: string): boolean =>
  isInsideOrEqual(a, b) || isInsideOrEqual(b, a);

export interface CoreOrgProjectFolderInspectionOptions {
  readonly catalog: Pick<OrgProjectCatalogService, 'refresh'>;
  readonly dataRoot: string;
  readonly git: () => GitRepositoryReader | undefined;
  readonly gitTimeoutMs: number;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly platform: string | null;
}

function workspaceRootsOf(item: FolderInspectionWorkspace): string[] {
  if (item.type === 'single-repo') return [item.repoPath];
  if (item.type === 'cowork')
    return [
      ...(item.externalPath ? [item.externalPath] : []),
      ...(item.attachedRepoPaths ?? []),
    ];
  return [
    ...(item.sourceRepoPath ? [item.sourceRepoPath] : []),
    ...item.repos.map((r) => r.repoPath),
  ];
}

export function createCoreOrgProjectFolderInspectionModule(
  options: CoreOrgProjectFolderInspectionOptions,
): RuntimeModule {
  const { catalog, dataRoot, git, gitTimeoutMs, canopyJson } = options;
  const win32 = options.platform === 'win32';
  const absPath = (v: unknown): string | undefined =>
    typeof v === 'string' && isQualifiedHostPath(v, win32) ? v : undefined;
  const readers = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const indexReader = readers.index(normalizeCoreWorkspaceActivitySectionOrder);
  const manifestReader = readers.manifest();
  const defaultCloneRoot = join(dataRoot, 'repos');
  const requireGit = (): GitRepositoryReader => {
    const reader = git();
    if (!reader) throw new Error('Git reader unavailable');
    return reader;
  };
  const rejectUnsafe = async (dir: string): Promise<void> => {
    for (const candidate of canopyJson.candidates(dir)) {
      const info = await lstat(candidate).catch(() => null);
      if (info && (!info.isFile() || info.size > MAX_MANIFEST_BYTES))
        throw new Error('unsupported-project-file');
    }
  };
  const readManifest = async (
    dir: string,
  ): Promise<CanopyJsonScriptsView | null> => {
    const verdict = await canopyJson.read(dir);
    if (verdict.kind === 'invalid') throw new Error(verdict.message);
    return verdict.kind === 'valid' ? verdict.file : null;
  };

  async function readWorkspaceEntry(entry: {
    id: string;
    name: string;
    type: 'single-repo' | 'multi-repo' | 'cowork';
  }): Promise<FolderInspectionWorkspace | null> {
    const read = await manifestReader.read(entry.id).catch(() => null);
    if (!read || read.authority === 'unreadable') return null;
    if (read.authority === 'absent')
      return entry.type === 'single-repo'
        ? null
        : entry.type === 'multi-repo'
          ? { id: entry.id, name: entry.name, type: 'multi-repo', repos: [] }
          : { id: entry.id, type: 'cowork' };
    const { document } = read;
    const { view } = readW5ManifestView(document);
    const owner =
      classifyPersistedWorkspaceOwner(document.owner).kind === 'organization'
        ? { type: 'organization' as const }
        : undefined;
    if (entry.type === 'single-repo') {
      const repoPath = absPath(view.repoPath);
      return repoPath
        ? { id: entry.id, type: 'single-repo', repoPath, owner }
        : null;
    }
    if (entry.type === 'cowork')
      return {
        id: entry.id,
        type: 'cowork',
        externalPath: absPath(document.externalPath),
        attachedRepoPaths: view.repos.flatMap(
          (repo) => absPath(repo.repoPath) ?? [],
        ),
        owner,
      };
    let repos: readonly { readonly name: string; readonly repoPath: string }[] =
      view.repos;
    const sourceRepoPath = absPath(view.sourceRepoPath);
    if (sourceRepoPath) {
      try {
        await rejectUnsafe(sourceRepoPath);
        repos = await readOverlaidRepos(
          {
            type: view.type,
            ...(view.repoPath !== undefined && { repoPath: view.repoPath }),
            sourceRepoPath,
            repos: view.repos,
            suppressedRepoIds: normalizeSuppressedRepoIds(
              document.suppressedRepoIds,
            ),
          },
          { dataRoot, canopyJson },
        );
      } catch {}
    }
    if (repos.some((r) => !absPath(r.repoPath)))
      throw new Error('Workspace repository path must be qualified');
    return {
      id: entry.id,
      name: entry.name,
      type: 'multi-repo',
      sourceRepoPath,
      temporary: view.temporary === true ? true : undefined,
      repos,
      owner,
    };
  }

  async function listW5Workspaces(): Promise<FolderInspectionWorkspace[]> {
    const snapshot = await indexReader.readStored();
    if (snapshot.authority === 'unreadable')
      throw new Error('Workspace index unreadable');
    const sorted = [...snapshot.entries].sort((a, b) => a.order - b.order);
    return (await Promise.all(sorted.map(readWorkspaceEntry))).filter(
      (w): w is FolderInspectionWorkspace => w !== null,
    );
  }

  async function assertImportable(
    folder: string,
    items: readonly FolderInspectionWorkspace[],
    {
      allowInsideDataDir,
      ignoreAttachedRepositories,
    }: {
      readonly allowInsideDataDir: boolean;
      readonly ignoreAttachedRepositories?: boolean;
    },
  ): Promise<void> {
    if (!allowInsideDataDir && overlaps(await canonicalPath(dataRoot), folder))
      throw new Error('Folder overlaps app data directory');
    for (const item of items)
      for (const root of workspaceRootsOf(
        ignoreAttachedRepositories && item.type === 'cowork'
          ? { ...item, attachedRepoPaths: [] }
          : item,
      ))
        if (overlaps(await canonicalPath(root), folder))
          throw new Error('Folder overlaps existing project');
  }

  const sharedDeps: Omit<OrgMemberFolderInspectorDeps, 'git'> = {
    realpath,
    manifest: {
      rejectUnsafe,
      hasMultipleRepos: async (dir: string) => {
        const file = await readManifest(dir);
        return (
          file !== null && Object.prototype.hasOwnProperty.call(file, 'repos')
        );
      },
      repositories: async (dir: string) =>
        ((await readManifest(dir))?.repos ?? []).map((repo) => {
          const name: unknown = Reflect.get(repo, 'name');
          if (typeof name !== 'string' || typeof repo.url !== 'string')
            throw new Error('Invalid multi-repo manifest entry');
          return { name, url: repo.url };
        }),
    },
    sidebar: { list: listW5Workspaces, assertImportable },
    catalog: {
      refresh: async (organizationId: string) => {
        const snap = await catalog.refresh(
          { kind: 'organization', organizationId },
          { force: true },
        );
        if (snap.stale || snap.error)
          throw new Error('Organization project catalog unavailable');
        return { projects: snap.projects, stale: false };
      },
    },
    dataDir: { root: () => dataRoot, defaultCloneRoot: () => defaultCloneRoot },
  };

  function gitDeps(signal: AbortSignal): OrgMemberFolderInspectorDeps['git'] {
    const gitRead = (
      read: Parameters<GitRepositoryReader['read']>[0],
      cwd: string,
    ): Promise<string> =>
      requireGit().read(read, cwd, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(gitTimeoutMs)]),
        environment: undefined,
      });
    return {
      topLevel: async (dir) => {
        requireGit();
        try {
          await gitRead({ kind: 'git-dir', directory: dir }, dataRoot);
        } catch (error) {
          if (signal.aborted) throw error;
          return error instanceof GitRepositoryReadError &&
            error.notGitRepository
            ? { kind: 'none' }
            : { kind: 'unknown' };
        }
        const raw = (
          await gitRead({ kind: 'toplevel', directory: dir }, dataRoot)
        ).trim();
        if (!raw) throw new Error('Git returned an empty top level');
        return { kind: 'repository', topLevel: raw };
      },
      commonDir: async (dir) => {
        const raw = (await gitRead({ kind: 'common-dir' }, dir)).trim();
        if (!raw) throw new Error('Git returned an empty common dir');
        return realpath(resolve(dir, raw));
      },
      remoteUrl: (dir) =>
        readStrictOriginUrl(requireGit(), dir, gitTimeoutMs, signal),
    };
  }

  return defineRuntimeModule({
    name: 'core.orgProject.folderInspection',
    plane: 'core',
    definitions: {
      queries: CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.orgProject.folder.inspect': async (
          params,
          context,
        ): Promise<CoreOrgProjectFolderInspectResult> => {
          if (
            !params.path ||
            params.path.includes('\0') ||
            !isQualifiedHostPath(params.path, win32)
          )
            return { kind: 'refused', reason: 'unreadable' };
          const result = await createOrgMemberFolderInspector({
            ...sharedDeps,
            git: gitDeps(context.signal),
          }).inspect(params.organizationId, params.path);
          context.signal.throwIfAborted();
          return toWireOrgProjectFolderInspectResult(result);
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
