import type { AgentProviderType } from '../agent-providers';
import type { ChatModel } from '../chat-models';
import type { AgentExecutionHarness } from '../models';
import type { ChatTabPluginSelections } from '../plugins/selections';
import type { ClaudeConnectorAvailability } from '../remote-control/shell/claude-connector-availability';
import type { SharedRunMetadata } from '../runs';

export interface WorktreeChatBadgeChatRef {
  chatId: string;
  title?: string;
  providerType?: AgentProviderType;
  preview?: string;
  markedUnread?: boolean;
}

export interface CoworkWorkEntrySummary {
  version: 1;
  sourceMtimeNs?: string;
  backfillFailedAtMs?: number;
  title: string;
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  chatCount: number;
  sharedRun?: SharedRunMetadata;
  unreadChats?: WorktreeChatBadgeChatRef[];
  chats: CoworkWorkEntryChatSummary[];
}

export interface CoworkWorkEntryChatSummary {
  claudeConnectorAvailability?: ClaudeConnectorAvailability;
  id: string;
  title: string;
  customTitle?: string;
  description?: string;
  createdAt: string;
  lastMessageAt: string;
  lastMessageRole?: 'user' | 'assistant';
  providerType?: AgentProviderType;
  executionHarness?: AgentExecutionHarness;
  executionHarnessExplicitlyChosen?: boolean;
  model?: ChatModel;
  unread?: boolean;
  pluginSelections?: ChatTabPluginSelections;
}
