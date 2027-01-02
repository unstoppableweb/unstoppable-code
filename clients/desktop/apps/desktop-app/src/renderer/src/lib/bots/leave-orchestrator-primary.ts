import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export async function leaveOrchestratorPrimary(): Promise<void> {
  const store = useStandaloneChatStore.getState();
  if (
    !store.initialized ||
    store.scopedWorkspaceId !== APP_ADVISOR_PROJECT_ID ||
    store.activeWorkEntryId !== BOT_PRIMARY_SCOPE_ID
  )
    return;
  const next = store.workEntries[0];
  if (next !== undefined) await store.selectWorkEntry(next.id);
  else await store.createWorkEntry();
}
