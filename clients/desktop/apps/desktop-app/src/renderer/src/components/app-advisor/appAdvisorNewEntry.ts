import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export async function startAppAdvisorNewEntry(): Promise<void> {
  dismissPageLikeViewers();
  await useStandaloneChatStore.getState().createWorkEntry();
}
