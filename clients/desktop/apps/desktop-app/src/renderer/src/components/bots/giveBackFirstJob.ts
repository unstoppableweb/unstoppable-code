import { returnHomeDraft } from '@/components/home/homeDraftPersistence';
import { useGitHubStore } from '@/stores/githubStore';
import { useHomeComposerStore } from '@/stores/homeComposerStore';

export function giveBackFirstJob(text: string): void {
  returnHomeDraft({
    workspaceId: useHomeComposerStore.getState().workspaceId,
    mode: 'chat',
    text,
    fileReferences: [],
    attachments: [],
  });
  useGitHubStore
    .getState()
    .addToast(
      'Your first message to the new Bot may not have been sent. It’s saved in New task.',
      'info',
      undefined,
      { forceInApp: true },
    );
}
