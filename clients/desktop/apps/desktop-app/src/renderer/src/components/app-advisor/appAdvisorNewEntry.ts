import { dismissPageLikeViewers } from '@/lib/dismissPageLikeViewers';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

/**
 * A fresh entry of the Bot shown (the Orchestrator, or the custom Bot whose
 * `select_bot` carried it, CAN-8682), from the docked page's New chat. Like the full
 * window's titlebar New chat, it first closes the page-like viewers (the
 * archived overview and viewer, Empty trash), which would otherwise keep
 * covering the new entry's composer.
 */
export async function startAppAdvisorNewEntry(): Promise<void> {
  dismissPageLikeViewers();
  await useStandaloneChatStore.getState().createWorkEntry();
}
