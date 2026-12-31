import type {
  CloudWorktreeRepositoryDto,
  CloudWorktreeSetupStatus,
  CloudWorktreeSummaryDto,
} from './cloud-worktree-contracts';

export interface CloudWorktreeSetupScript {
  readonly scriptKey: string;
  readonly name: string;
  readonly repository?: CloudWorktreeRepositoryDto;
  readonly setup: CloudWorktreeSetupStatus;
}

function setupScript(
  setup: CloudWorktreeSetupStatus | null | undefined,
  repository?: CloudWorktreeRepositoryDto,
): CloudWorktreeSetupScript[] {
  if (
    setup == null ||
    setup.command === '' ||
    (setup.status === 'succeeded' && setup.command === undefined)
  )
    return [];
  return [
    {
      scriptKey:
        repository === undefined
          ? 'project:setup'
          : `workspace-repo:${repository.externalId}:setup`,
      name:
        repository === undefined ? 'Setup' : `${repository.fullName}: Setup`,
      ...(repository === undefined ? {} : { repository }),
      setup,
    },
  ];
}

export function cloudWorktreeSetupScripts(
  worktree: Pick<CloudWorktreeSummaryDto, 'setup' | 'repositories'>,
): CloudWorktreeSetupScript[] {
  if (
    worktree.repositories.length === 1 ||
    !worktree.repositories.some((repository) => repository.setup !== undefined)
  )
    return setupScript(worktree.setup);
  return worktree.repositories.flatMap((repository) =>
    setupScript(repository.setup, repository),
  );
}
