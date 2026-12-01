// ---------------------------------------------------------------------------
// Project workflows in cloud runs (CAN-6672, plan CP-29): a project
// definition (`project--<path>`) resolves from the checkout the run starts
// from, at its pinned head.
//
// - A repository project's folder run reads the file from the root
//   repository at the commit its checkout is pinned to.
// - A worktree run reads it from the worktree's root repository at the head
//   the web last recorded for it, else its base. A commit only the sandbox
//   holds (not pushed) can't be read, and the start says so. A local
//   worktree's run (CAN-6869) reads it at the head it pushed instead.
// - A Cowork project has no repository, and a global run no checkout, so
//   neither runs a project workflow.
//
// The id's path is inside the project's pipelines folder, as desktop
// discovers it: `<config folder>/pipelines/<path>`, trying each config
// folder the web brands name (`.canopy`, `.unstoppable-code`) in order and
// reading the first that holds the file. A same-named file elsewhere in the
// repository is never read.
//
// The run service pins the document it read with the commit, so every
// incarnation and replay runs that snapshot, as it does for every source.
// ---------------------------------------------------------------------------

import 'server-only';
import { WEB_BRANDS } from '@canopy/brand/web';
import { refuse } from '@/lib/web-core/operations';
import type { CloudRunLocation } from './cloud-run-location';

/** Where a project workflow was read: the repository and the commit. */
export interface CloudRunProjectDefinitionRef {
  /** `owner/name` on GitHub. */
  readonly repository: string;
  readonly commitSha: string;
  /** The YAML file's repository-relative path. */
  readonly path: string;
}

export interface CloudRunProjectDefinition {
  readonly document: string;
  readonly ref: CloudRunProjectDefinitionRef;
}

/** Reads a project workflow for a run's place, or throws the refusal. */
export type CloudRunProjectDefinitionRead = (
  caller: { readonly userId: number },
  location: CloudRunLocation | undefined,
  /** The path the `project--` id names, inside the pipelines folder. */
  pipelinePath: string,
) => Promise<CloudRunProjectDefinition>;

/** The repository files the read needs. */
export interface CloudRunProjectFileSource {
  /** A worktree's root repository and the head to read, or null. */
  worktreeHead(
    userId: number,
    worktreeId: string,
  ): Promise<{
    readonly repository: string;
    readonly commitSha: string;
  } | null>;
  /** The file's bytes at the commit, or null when it holds none. */
  file(
    userId: number,
    repository: string,
    path: string,
    commitSha: string,
  ): Promise<Uint8Array | null>;
}

const OUTSIDE_CHECKOUT = () =>
  refuse(
    'failed_precondition',
    "A project's workflow runs in that project's folder or one of its worktrees.",
    {
      code: 'core.pipeline.cloudRunRefused',
      details: { reason: 'project_workflow_place' },
    },
  );

/**
 * The project config folders the web brands name, primary brand first, each
 * once: where a project's `pipelines` folder may be.
 */
export const CLOUD_RUN_PROJECT_CONFIG_DIRS: readonly string[] = [
  ...new Set(
    WEB_BRANDS.flatMap((brand) => brand.storage.projectConfigDirNames),
  ),
];

export function cloudRunProjectDefinitionRead(
  source: CloudRunProjectFileSource,
  configDirs: readonly string[] = CLOUD_RUN_PROJECT_CONFIG_DIRS,
): CloudRunProjectDefinitionRead {
  return async (caller, location, pipelinePath) => {
    let at: { readonly repository: string; readonly commitSha: string };
    switch (location?.kind) {
      case 'project': {
        const root = location.checkouts[0];
        if (root === undefined) throw OUTSIDE_CHECKOUT();
        at = { repository: root.repository, commitSha: root.baseSha };
        break;
      }
      case 'worktree': {
        const head = await source.worktreeHead(
          caller.userId,
          location.worktreeId,
        );
        if (head === null)
          throw refuse('not_found', 'This project or worktree was not found.');
        // A local worktree's run reads it at the head it pushed (CAN-6869).
        at =
          location.head === undefined
            ? head
            : { repository: head.repository, commitSha: location.head.headSha };
        break;
      }
      case 'cowork':
      case undefined:
        throw OUTSIDE_CHECKOUT();
    }
    let bytes: Uint8Array | null = null;
    let path = '';
    for (const dir of configDirs) {
      path = `${dir}/pipelines/${pipelinePath}`;
      bytes = await source.file(
        caller.userId,
        at.repository,
        path,
        at.commitSha,
      );
      if (bytes !== null) break;
    }
    if (bytes === null)
      throw refuse(
        'not_found',
        `This workflow isn't in ${at.repository} at ${at.commitSha.slice(0, 7)}. If it's only in the worktree's sandbox, push its branch first.`,
        { code: 'core.pipeline.definitionNotFound' },
      );
    let document: string;
    try {
      document = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw refuse('failed_precondition', "This workflow file isn't text.", {
        code: 'core.pipeline.definitionInvalid',
      });
    }
    return { document, ref: { ...at, path } };
  };
}

/** The production source: Prisma rows and GitHub with the user's token. */
export const PRISMA_CLOUD_RUN_PROJECT_FILE_SOURCE: CloudRunProjectFileSource = {
  async worktreeHead(userId, worktreeId) {
    const { readOwnedWorktreeRow } =
      await import('@/lib/cloud/cloud-worktree-store');
    const row = await readOwnedWorktreeRow(userId, worktreeId);
    // The repositories are in the project's order: the root first.
    const root = row?.repositories[0];
    if (root === undefined) return null;
    const repository = root.cloudWorkspaceRepository;
    return {
      repository: `${repository.ownerLogin}/${repository.repoName}`,
      commitSha: root.headSha ?? root.baseSha,
    };
  },
  async file(userId, repository, path, commitSha) {
    const [ownerLogin, repoName] = repository.split('/');
    if (ownerLogin === undefined || repoName === undefined) return null;
    const [{ readCloudRunProjectFile }, { checkoutRefusal }] =
      await Promise.all([
        import('@/lib/cloud/cloud-worktrees'),
        import('./cloud-run-location-source'),
      ]);
    try {
      return await readCloudRunProjectFile(
        userId,
        { ownerLogin, repoName },
        path,
        commitSha,
      );
    } catch (error) {
      throw checkoutRefusal(error);
    }
  },
};

export const PRISMA_CLOUD_RUN_PROJECT_DEFINITIONS: CloudRunProjectDefinitionRead =
  cloudRunProjectDefinitionRead(PRISMA_CLOUD_RUN_PROJECT_FILE_SOURCE);
