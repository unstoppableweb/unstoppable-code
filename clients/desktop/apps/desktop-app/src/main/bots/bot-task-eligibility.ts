import { APP_ADVISOR_WORKTREE_ID } from '@canopy/desktop-shared/types';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';

export function isBotTaskId(entryId: string): boolean {
  return (
    entryId !== APP_ADVISOR_WORKTREE_ID && entryId !== COWORK_HOME_WORKTREE_ID
  );
}
