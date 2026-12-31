import 'server-only';
import { WEB_BRANDS } from '@canopy/brand/web';
import { refuse } from '@/lib/web-core/operations';
import type { CloudRunLocation } from './cloud-run-location';

export interface CloudRunProjectDefinitionRef {
  readonly repository: string;
  readonly commitSha: string;
  readonly path: string;
}

export interface CloudRunProjectDefinition {
  readonly document: string;
  readonly ref: CloudRunProjectDefinitionRef;
}

export type CloudRunProjectDefinitionRead = (
  caller: { readonly userId: number },
  location: CloudRunLocation | undefined,
  pipelinePath: string,
) => Promise<CloudRunProjectDefinition>;

export interface CloudRunProjectFileSource {
  worktreeHead(
    userId: number,
    worktreeId: string,
  ): Promise<{
    readonly repository: string;
    readonly commitSha: string;
  } | null>;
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

export const PRISMA_CLOUD_RUN_PROJECT_FILE_SOURCE: CloudRunProjectFileSource = {
  async worktreeHead(userId, worktreeId) {
    const { readOwnedWorktreeRow } =
      await import('@/lib/cloud/cloud-worktree-store');
    const row = await readOwnedWorktreeRow(userId, worktreeId);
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
