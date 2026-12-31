import type { ChatStateV2RepositoryOptions } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

export const DAEMON_CHAT_REPOSITORY_OPTIONS = {
  enableFormat4: true,
  deltaJournalIncrementalStreamMetadata: true,
  format4Promotion: (): false => false,
} as const satisfies Partial<ChatStateV2RepositoryOptions>;
