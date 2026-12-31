import { APP_ADVISOR_WORKTREE_ID } from '@canopy/desktop-shared/types';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';

/**
 * A Bot project's work entry is a Bot task unless it is a reserved non-task
 * slot: the Orchestrator's legacy global slot or the Cowork home. The one
 * predicate behind Bot task discovery (counts, enumeration and every explicit
 * Bot target) and the legacy task migration's admission (CAN-9553 Rule K).
 */
export function isBotTaskId(entryId: string): boolean {
  return (
    entryId !== APP_ADVISOR_WORKTREE_ID && entryId !== COWORK_HOME_WORKTREE_ID
  );
}
