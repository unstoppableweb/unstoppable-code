import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';

/**
 * The task whose chats this window shows: the selected task, or a paired
 * computer's task open in its place (CAN-8042). Only chat code reads it;
 * code that may hand a task's ids to this computer reads `selectedWorktree`.
 */
export function activeChatSelection(
  state: Pick<ChatState, 'selectedWorktree' | 'pairedChatSelection'>,
): WorktreeSelection | null {
  return state.selectedWorktree ?? state.pairedChatSelection;
}
