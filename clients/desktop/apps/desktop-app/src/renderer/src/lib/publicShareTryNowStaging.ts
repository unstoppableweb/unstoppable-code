import type { Descendant } from 'slate';
import { useChatStore } from '@/stores/chatStore';
import { useNavigationStore } from '@/stores/navigationStore';

export function stageSkillStarterPrompt(prompt: string): void {
  const navigation = useNavigationStore.getState();
  const chat = useChatStore.getState();
  const worktree = chat.selectedWorktree;
  if (!worktree) {
    navigation.requestHomeComposerText(prompt);
    return;
  }
  chat.createTab({
    projectId: worktree.projectId,
    worktreeId: worktree.worktreeId,
  });
  const key = `${worktree.projectId}/${worktree.worktreeId}`;
  const newTabId = useChatStore.getState().worktreeChats[key]?.activeTabId;
  if (newTabId) {
    const draft: Descendant[] = [
      { type: 'paragraph', children: [{ text: prompt }] },
    ];
    chat.saveTabDraft(newTabId, draft);
  }
  navigation.navigate('main');
}
