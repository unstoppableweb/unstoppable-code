import { create } from 'zustand';
import type { LegacyTask } from '@/components/bots/useLegacyTaskMigration';

interface BotConversationsState {
  /** The Bot page's Conversations panel shows beside it (CAN-10248). */
  readonly open: boolean;
  /**
   * Migrate into a Bot for one of the Orchestrator's conversations, while the
   * sidebar's Bots section offers it (CAN-9556); null otherwise. The section
   * owns the migration and its dialog, and the Bot page's Conversations
   * offers it on each row.
   */
  readonly migrate: ((task: LegacyTask) => void) | null;
}

export const useBotConversationsStore = create<BotConversationsState>(() => ({
  open: false,
  migrate: null,
}));

export function setBotConversationsOpen(open: boolean): void {
  useBotConversationsStore.setState({ open });
}

export function setBotConversationsMigrate(
  migrate: ((task: LegacyTask) => void) | null,
): void {
  useBotConversationsStore.setState({ migrate });
}
