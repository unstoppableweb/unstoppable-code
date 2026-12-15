import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  CORE_WORKSPACE_BASELINE_FILE_INDEX_PAGE_FILES,
  type CoreWorkspaceBaselineFileIndexGetResult as Result,
  type WorkerGitRepoShadowEnsureResult,
} from '@canopy/protocol/canopy-core';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext as Context } from '../../runtime/types';
import {
  deferIgnoredDirectories,
  readIgnoredPathMatcher,
  walkFileIndex,
  type FilesystemSearchInputs,
} from '../filesystem/file-search';
import type { WorkspaceConfigFile } from './workspace-config-types';

type Repo = Result['repos'][number];
type Scope = { workspaceId: string; repoId?: string };
type Source = Pick<Repo, 'repoId' | 'rootKind'> & {
  repoName?: string;
  repoPath: string;
};
type Config = Pick<
  WorkspaceConfigFile,
  'type' | 'repoPath' | 'sourceRepoPath' | 'repos'
>;

/** The daemon's ports for `core.workspace.baselineFileIndex.get` (CAN-9912 G3). */
export interface BaselineFileIndexPorts {
  readonly config: (workspaceId: string) => Promise<Config>;
  /** The main checkout of a configured path. */
  readonly referenceRoot: (configured: string) => Promise<string>;
  readonly origin: (
    scope: Scope,
    context: Context,
  ) => Promise<'present' | 'absent' | 'notRepository'>;
  /** The `index` shadow ensure, dispatched as the request's own caller. */
  readonly ensureShadow: (
    scope: Scope,
    context: Context,
  ) => Promise<WorkerGitRepoShadowEnsureResult>;
  readonly inputs: (
    signal: AbortSignal,
  ) => Promise<
    Pick<FilesystemSearchInputs, 'matcher' | 'listIgnoredPathEntries'>
  >;
}

const TTL_MS = 60_000;
// Well under the 8 MiB frame (Ruling 08:25 Q8).
const PAGE_BYTES = 4 * 1024 * 1024;
const MAX_OPEN = 64;
const isChild = (id: string | undefined): id is string =>
  id !== undefined && id !== WORKSPACE_ROOT_REPO_ID;

/** Desktop main's sources, unchanged: the repo, or the root and children. */
function sourcesOf(config: Config, repoId: string | undefined): Source[] {
  const child = (repo: Config['repos'][number]): Source => ({
    repoId: repo.id,
    repoName: repo.name,
    rootKind: 'git-repo',
    repoPath: repo.repoPath,
  });
  const { repoPath } = config;
  if (config.type === 'single-repo')
    return repoPath
      ? [{ repoId: 'baseline', rootKind: 'git-repo', repoPath }]
      : [];
  if (config.type !== 'multi-repo') return [];
  if (isChild(repoId))
    return config.repos
      .filter(({ id }) => id === repoId)
      .slice(0, 1)
      .map(child);
  const root: Source[] = config.sourceRepoPath
    ? [
        {
          repoId: WORKSPACE_ROOT_REPO_ID,
          repoName: WORKSPACE_ROOT_REPO_NAME,
          rootKind: 'workspace-root',
          repoPath: config.sourceRepoPath,
        },
      ]
    : [];
  return [...root, ...config.repos.map(child)];
}

interface Open {
  readonly owner: string;
  readonly workspaceId: string;
  readonly repos: Repo[];
  repo: number;
  file: number;
  at: number;
}

/**
 * Home's baseline file index on core-daemon (CAN-9912 G3): each source's
 * default-branch shadow (or a local-only repository's own checkout), walked
 * as desktop main walked it, cached per checkout for 60 s and paged below
 * one frame. A source whose own sync fails is omitted; a refusal fails all.
 */
export function createBaselineFileIndexHandler(
  ports: BaselineFileIndexPorts,
  /** Tests only: a smaller page. */
  limits: { pageFiles?: number; pageBytes?: number } = {},
): (
  params: Scope & { force?: boolean; cursor?: string },
  context: Context,
) => Promise<Result> {
  const listings = new Map<string, { at: number; files: Repo['files'] }>();
  const open = new Map<string, Open>();
  const sweep = <T extends { at: number }>(
    map: Map<string, T>,
    now: number,
  ): void =>
    map.forEach((entry, key) => {
      if (now - entry.at >= TTL_MS) map.delete(key);
    });

  const listing = async (
    path: string,
    force: boolean,
    signal: AbortSignal,
  ): Promise<Repo['files']> => {
    const cached = force ? undefined : listings.get(path);
    if (cached && Date.now() - cached.at < TTL_MS) return cached.files;
    const { matcher, listIgnoredPathEntries: list } =
      await ports.inputs(signal);
    const isIgnored = await readIgnoredPathMatcher(
      list ? (): Promise<readonly string[]> => list(path) : null,
    );
    const walked = await walkFileIndex(
      { absolutePath: path, excludedDescendantRoots: [] },
      { matcher: deferIgnoredDirectories(matcher, isIgnored) },
    );
    const files = walked.files.map(
      ({ relativePath, filename, absolutePath }) => ({
        relativePath,
        filename,
        absolutePath,
        isIgnored: isIgnored(relativePath),
      }),
    );
    sweep(listings, Date.now());
    listings.set(path, { at: Date.now(), files });
    return files;
  };

  const entry = async (
    workspaceId: string,
    { repoPath, repoName, ...source }: Source,
    force: boolean,
    context: Context,
  ): Promise<Repo | null> => {
    let path: string;
    let canonical: string;
    try {
      canonical = await ports.referenceRoot(repoPath);
      // `baseline` and the workspace root name the workspace's repository.
      const scope =
        isChild(source.repoId) && source.repoId !== 'baseline'
          ? { workspaceId, repoId: source.repoId }
          : { workspaceId };
      if ((await ports.origin(scope, context)) === 'absent') {
        path = canonical; // Local-only: no remote default branch to mirror.
      } else {
        const shadow = await ports.ensureShadow(scope, context);
        if (shadow.outcome !== 'ready') return null;
        path = shadow.checkoutPath;
      }
    } catch (error) {
      // Only one source's own sync failure omits it.
      const { kind, code } =
        error instanceof CanopyOperationError ? error.payload : {};
      if (
        kind !== undefined &&
        kind !== 'internal' &&
        code !== 'worker.git.repoShadow.noDefaultBranch' &&
        code !== 'worker.git.repoShadow.fetchFailed'
      )
        throw error;
      return null;
    }
    return {
      repoId: source.repoId,
      repoName: repoName ?? basename(canonical),
      absolutePath: path,
      rootKind: source.rootKind,
      files: await listing(path, force, context.signal),
    };
  };

  const page = (state: Open, key: string): Result => {
    let budget = limits.pageBytes ?? PAGE_BYTES;
    const most =
      limits.pageFiles ?? CORE_WORKSPACE_BASELINE_FILE_INDEX_PAGE_FILES;
    let count = 0;
    const repos = state.repos.map((repo) => ({
      ...repo,
      files: [] as Repo['files'],
    }));
    for (; state.repo < repos.length; state.repo++, state.file = 0) {
      const files = state.repos[state.repo].files;
      for (; state.file < files.length; state.file++, count++) {
        const size = Buffer.byteLength(JSON.stringify(files[state.file])) + 1;
        if (count > 0 && (count >= most || size > budget))
          return { repos, nextCursor: key };
        repos[state.repo].files.push(files[state.file]);
        budget -= size;
      }
    }
    open.delete(key);
    return { repos, nextCursor: null };
  };

  return async (params, context) => {
    const { principalId, clientInstanceId } = context.caller;
    const owner = `${principalId}\0${clientInstanceId}`;
    const now = Date.now();
    sweep(open, now);
    if (params.cursor !== undefined) {
      const state = open.get(params.cursor);
      if (state?.owner !== owner || state.workspaceId !== params.workspaceId)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: 'This file index page has expired.',
          retry: { kind: 'never' },
        });
      state.at = now;
      return page(state, params.cursor);
    }
    const config = await ports.config(params.workspaceId);
    const entries = await Promise.all(
      sourcesOf(config, params.repoId).map((source) =>
        entry(params.workspaceId, source, params.force === true, context),
      ),
    );
    const oldest = open.keys().next();
    if (open.size >= MAX_OPEN && !oldest.done) open.delete(oldest.value);
    const key = randomUUID();
    const repos = entries.filter((repo): repo is Repo => repo !== null);
    const state: Open = {
      owner,
      workspaceId: params.workspaceId,
      repos,
      repo: 0,
      file: 0,
      at: now,
    };
    open.set(key, state);
    return page(state, key);
  };
}
