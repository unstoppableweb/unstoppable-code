import {
  mayHaveReviewChat,
  removeCodeReviewChatsForWorktree,
} from './code-review-cleanup';
import { listCodeReviewTargets } from './code-review-registry';
import { logMainProcessWarn } from './main-process-logging';
import { getArchivedContainerTrackedPlansPath } from './paths';
import {
  hasMalformedPlanId,
  MALFORMED_PLAN_ID_WARNING,
  mayHavePlanChat,
  mayHavePlanChatUnderMalformedId,
  planLookupWarning,
  readPlanChatOwners,
  readPlanIds,
  removePlanExploreChatsForWorktree,
} from './plan-explore-cleanup';
import { resolveTrackedPlansFilePath } from './resolve-worktree';
import { WorktreeChatsKeptError } from './worktree-data-cleanup';

export async function removePlanAndReviewChatsOfProject(
  projectId: string,
  worktrees: {
    readonly live: readonly string[];
    readonly archived: readonly string[];
  },
): Promise<void> {
  const planIds = new Map<string, readonly string[]>();
  const add = (worktreeId: string, ids: readonly string[] = []): void => {
    planIds.set(worktreeId, [...(planIds.get(worktreeId) ?? []), ...ids]);
  };
  const kept: string[] = [];
  const onChatKept = (warning: string): void => {
    kept.push(warning);
  };

  let plansRead = true;
  let planFailure: { readonly error: unknown } | undefined;
  for (const [id, file] of [
    ...worktrees.live.map(
      (id) => [id, resolveTrackedPlansFilePath(projectId, id)] as const,
    ),
    ...worktrees.archived.map(
      (id) =>
        [id, getArchivedContainerTrackedPlansPath(projectId, id)] as const,
    ),
  ]) {
    add(id);
    try {
      const read = await readPlanIds(file);
      add(id, read.planIds);
      plansRead &&= read.complete;
    } catch (error) {
      plansRead = false;
      planFailure ??= { error };
    }
  }
  const owns = (owner: { readonly projectId: string }): boolean =>
    owner.projectId === projectId;
  let malformed = !plansRead;
  try {
    const owners = await readPlanChatOwners();
    malformed ||= hasMalformedPlanId(owners, owns);
    for (const owner of owners.values()) if (owns(owner)) add(owner.worktreeId);
  } catch (error) {
    planFailure ??= { error };
  }
  const knownPlanIds = Array.from(planIds.values()).flat();
  if (planFailure) {
    if (await mayHavePlanChat({ owns, planIds: knownPlanIds, plansRead }))
      onChatKept(planLookupWarning(planFailure.error));
  } else if (malformed && (await mayHavePlanChatUnderMalformedId(knownPlanIds)))
    onChatKept(MALFORMED_PLAN_ID_WARNING);

  let reviewsRead = true;
  try {
    for (const owner of Object.values(await listCodeReviewTargets()))
      if (owns(owner)) add(owner.worktreeId);
  } catch (error) {
    reviewsRead = false;
    if (await mayHaveReviewChat(projectId))
      onChatKept(
        `Failed to look up the code review chats: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
  }
  if (kept.length > 0) throw new WorktreeChatsKeptError(kept);

  let warnings = 0;
  for (const [worktreeId, ids] of planIds) {
    if (reviewsRead)
      warnings += (
        await removeCodeReviewChatsForWorktree(
          projectId,
          worktreeId,
          onChatKept,
        )
      ).length;
    warnings += (
      await removePlanExploreChatsForWorktree(
        projectId,
        worktreeId,
        ids,
        onChatKept,
        true,
      )
    ).length;
  }
  if (kept.length > 0) throw new WorktreeChatsKeptError(kept);
  if (warnings > 0 || planFailure || !reviewsRead)
    logMainProcessWarn(
      'Some data beside the plan and review chats of a deleted project stays.',
      { warnings, plansRead: !planFailure, reviewsRead },
    );
}
