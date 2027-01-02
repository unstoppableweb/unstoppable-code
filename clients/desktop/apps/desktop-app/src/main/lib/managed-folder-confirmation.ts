import {
  confirmsManagedFolder,
  type ConfirmedRepositories,
  type ManagedFolderReview,
  type ProjectDeletionDiscardDescription,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { describeProjectDeletionDiscardThroughDaemon } from './daemon-worktree-discard-route';
import { getWorkspaceDir, w5RecordReadPaths } from './paths';
import { readWorkspaceIndexEntry } from './sidebar-items';
import {
  desktopW5FileStore,
  isDesktopW5TestStoreInstalled,
} from './w5-commit-log-file-store';
import { readWorkspaceConfigDetailed } from './workspace-persistence';
import {
  CONFIGURATION_UNAVAILABLE_REFUSAL,
  WorkspaceDeletionRefusedError,
} from './workspace-deletion-refusal';
import { getWorkspaceType } from './workspace-registry';

const NAMED_REPOSITORIES = 10;

export async function describeProjectDeletion(
  workspaceId: string,
  options: { readonly retainedArchives?: boolean } = {},
): Promise<ProjectDeletionDiscardDescription> {
  const description = await describeProjectDeletionDiscardThroughDaemon(
    workspaceId,
    options,
  );
  if (description.managedFolder) return description;
  const { authority, config } = await readWorkspaceConfigDetailed(workspaceId);
  if (
    authority === 'unreadable' ||
    (getWorkspaceType(workspaceId) ?? config.type) !== 'cowork'
  )
    return description;
  return {
    ...description,
    managedFolder: {
      repositories: [],
      search: config.externalPath === undefined ? 'unreadable' : 'complete',
    },
  };
}

async function readManagedFolderReview(
  workspaceId: string,
): Promise<ManagedFolderReview | undefined> {
  if (!isDesktopW5TestStoreInstalled())
    return (await describeProjectDeletion(workspaceId)).managedFolder;
  const { reviewManagedFolder } =
    await import('@canopy/core-runtime/node/workspace/managed-folder-repositories');
  const { readWorkspaceManifest } =
    await import('@canopy/core-runtime/node/workspace/read-formats');
  return reviewManagedFolder({
    dataDir: getWorkspaceDir(workspaceId),
    indexedType: (await readWorkspaceIndexEntry(workspaceId))?.type,
    manifest: readWorkspaceManifest(
      await desktopW5FileStore.read(w5RecordReadPaths.manifest(workspaceId)),
    ),
  });
}

function refusalAdvice(
  search: ManagedFolderReview['search'],
  confirmed: ConfirmedRepositories | undefined,
): string {
  if (confirmed)
    return search === 'complete'
      ? 'Delete the project again to review them.'
      : 'Try again.';
  return search === 'complete'
    ? "Update the app you're using, or delete the project on its own computer, to review this first."
    : "Try again. If this keeps happening, update the app you're using, or delete the project on its own computer.";
}

function refusalMessage(
  { repositories, search }: ManagedFolderReview,
  confirmed: ConfirmedRepositories | undefined,
): string {
  const names = repositories
    .slice(0, NAMED_REPOSITORIES)
    .map(({ path }) => (path === '.' ? 'the project folder itself' : path));
  if (repositories.length > names.length)
    names.push(`${repositories.length - names.length} more`);
  return [
    'Nothing was deleted.',
    ...(names.length > 0
      ? [
          `This project's folder contains Git repositories that would be deleted with it: ${names.join(', ')}.`,
        ]
      : []),
    ...(search === 'complete'
      ? []
      : [
          "The project's folder couldn't be fully checked for Git repositories.",
        ]),
    refusalAdvice(search, confirmed),
  ].join(' ');
}

export async function assertRepositoriesConfirmed(
  workspaceId: string,
  confirmed: ConfirmedRepositories | undefined,
): Promise<void> {
  const type = getWorkspaceType(workspaceId);
  if (type === 'single-repo' || type === 'multi-repo') return;
  const review = await readManagedFolderReview(workspaceId);
  if (!review && type === 'cowork')
    throw new WorkspaceDeletionRefusedError(
      'configuration-unavailable',
      CONFIGURATION_UNAVAILABLE_REFUSAL,
    );
  if (review && !confirmsManagedFolder(review, confirmed))
    throw new WorkspaceDeletionRefusedError(
      'repositories-unconfirmed',
      refusalMessage(review, confirmed),
    );
}
