import { readFile as readFileText } from 'node:fs/promises';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import {
  readWorkspaceManifest,
  type WorkspaceFileRead,
} from '../workspace/read-formats';
import type { ReferenceRepoRoot } from '../workspace/repo-shadow-baseline';
import { normalizeSuppressedRepoIds } from '../workspace/source-overlay';
import { readOverlaidRepos } from '../workspace/workspace-checkout-reads';

const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_WORKSPACE_ID_LENGTH = 512;

/** One repository a workspace's trusted manifest names, by repository id. */
export interface CodeGraphWorkspaceRepository {
  readonly repoId: string;
  /** The configured source checkout; null unless absolute and without NUL. */
  readonly repoPath: string | null;
}

interface WorkspaceSourcesInput {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly paths: {
    join(this: void, ...parts: string[]): string;
    isAbsolute(this: void, value: string): boolean;
  };
  readonly readFile?: (
    this: void,
    absolutePath: string,
  ) => Promise<WorkspaceFileRead>;
}

/**
 * The source checkout's config reads that lay a multi-repo's declared
 * repositories over its stored ones, as the daemon's `core.workspace.list`
 * does (CAN-8809).
 */
export interface CodeGraphWorkspaceSourceOverlay {
  readonly canopyJson: CanopyJsonSourcePort;
  /** The reference checkout of the configured source path. */
  readonly repoRoot: ReferenceRepoRoot;
}

/**
 * Each repository's configured source checkout, by repository id, from the
 * workspace's trusted manifest, as Electron main seeds first graphs from
 * (desktop `canonicalSourceByRepoId`): a single-repo `repoPath`, or a
 * multi-repo `sourceRepoPath` and each `repos[].repoPath`. Only absolute
 * paths without NUL are kept. An absent, unreadable or malformed manifest
 * gives an empty map: the first graph builds cold.
 */
export async function readCodeGraphWorkspaceSources(
  input: WorkspaceSourcesInput,
): Promise<ReadonlyMap<string, string>> {
  const sources = new Map<string, string>();
  for (const { repoId, repoPath } of (await readCodeGraphWorkspaceRepositories(
    input,
  )) ?? [])
    if (repoPath !== null) sources.set(repoId, repoPath);
  return sources;
}

/**
 * The repositories a workspace's trusted manifest names, root first, as
 * Electron main describes a workspace's base graphs (desktop
 * `describeCodeGraphBaseWorkspace`). With `overlay`, a multi-repo's members
 * are its effective ones, as main reads them through the sidebar's effective
 * config: the source checkout's config orders them, and drops the ones this
 * device suppressed or never stored. Null for a cowork project, or when the
 * manifest is absent, unreadable or malformed: no project with bases. An
 * invalid source config throws, as main's effective config read does.
 */
export async function readCodeGraphWorkspaceRepositories(
  input: WorkspaceSourcesInput & {
    readonly overlay?: CodeGraphWorkspaceSourceOverlay;
  },
): Promise<readonly CodeGraphWorkspaceRepository[] | null> {
  if (
    input.workspaceId.length > MAX_WORKSPACE_ID_LENGTH ||
    !WORKSPACE_ID.test(input.workspaceId)
  ) {
    return null;
  }
  const read = input.readFile ?? readManifestFile;
  let file: WorkspaceFileRead;
  try {
    file = await read(
      input.paths.join(
        input.dataRoot,
        'workspaces',
        input.workspaceId,
        'workspace.json',
      ),
    );
  } catch {
    return null;
  }
  const manifest = readWorkspaceManifest(file);
  if (manifest.authority !== 'ok') return null;
  const config = manifest.document;
  const type =
    config.type === undefined
      ? typeof config.repoPath === 'string'
        ? 'single-repo'
        : 'multi-repo'
      : config.type;
  const repositories: CodeGraphWorkspaceRepository[] = [];
  const keep = (repoId: string, value: unknown): void => {
    repositories.push({
      repoId,
      repoPath:
        typeof value === 'string' &&
        !value.includes('\0') &&
        input.paths.isAbsolute(value)
          ? value
          : null,
    });
  };
  if (type === 'single-repo') {
    keep(WORKSPACE_ROOT_REPO_ID, config.repoPath);
    return repositories;
  }
  if (type !== 'multi-repo') return null;
  if (config.sourceRepoPath) {
    keep(WORKSPACE_ROOT_REPO_ID, config.sourceRepoPath);
  }
  const stored: { id: string; name: string; repoPath: unknown }[] = [];
  if (Array.isArray(config.repos)) {
    for (const repository of config.repos) {
      if (typeof repository !== 'object' || repository === null) continue;
      const id: unknown = Reflect.get(repository, 'id');
      const name: unknown = Reflect.get(repository, 'name');
      if (typeof id === 'string') {
        stored.push({
          id,
          name: typeof name === 'string' ? name : id,
          repoPath: Reflect.get(repository, 'repoPath'),
        });
      }
    }
  }
  const source = config.sourceRepoPath;
  const members =
    input.overlay === undefined || typeof source !== 'string' || source === ''
      ? stored
      : await readOverlaidRepos(
          {
            type: 'multi-repo',
            sourceRepoPath: source,
            // The overlay copies each kept member's stored path, checked below.
            repos: stored.map(({ id, name, repoPath }) => ({
              id,
              name,
              repoPath: typeof repoPath === 'string' ? repoPath : '',
            })),
            suppressedRepoIds: normalizeSuppressedRepoIds(
              config.suppressedRepoIds,
            ),
          },
          { dataRoot: input.dataRoot, ...input.overlay },
        );
  for (const { id, repoPath } of members) keep(id, repoPath);
  return repositories;
}

async function readManifestFile(
  absolutePath: string,
): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFileText(absolutePath, 'utf8') };
  } catch (error) {
    return {
      state:
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ENOENT'
          ? 'absent'
          : 'unreadable',
    };
  }
}
