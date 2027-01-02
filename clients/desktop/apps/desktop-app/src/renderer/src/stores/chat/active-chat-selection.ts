import type { WorktreeSelection } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';

export function activeChatSelection(
  state: Pick<ChatState, 'selectedWorktree' | 'pairedChatSelection'>,
): WorktreeSelection | null {
  return state.selectedWorktree ?? state.pairedChatSelection;
}
