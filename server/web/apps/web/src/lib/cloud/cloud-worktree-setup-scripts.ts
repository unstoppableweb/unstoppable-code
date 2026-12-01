// A cloud worktree's setup commands as scripts: which the Scripts panel lists,
// under which key. Pure, so the browser's shell projection and the web core's
// worker.script operations (CAN-5708) list the same ones.
import type {
  CloudWorktreeRepositoryDto,
  CloudWorktreeSetupStatus,
  CloudWorktreeSummaryDto,
} from './cloud-worktree-contracts';

export interface CloudWorktreeSetupScript {
  /** `project:setup`, or `workspace-repo:<repository id>:setup`. */
  readonly scriptKey: string;
  /** The Scripts panel's label. */
  readonly name: string;
  /** Absent for the worktree's own setup. */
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

/**
 * One setup for a single-repository worktree, or one with no per-repository
 * setup; otherwise one per repository.
 */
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
