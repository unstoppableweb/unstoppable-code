// Work Entry summary shapes (CAN-9912 L6 W5). Type-only: the persisted
// `work-entries.json` summary that Electron main writes and the core-runtime
// codec reads, kept here so both sides name one type without core-runtime
// importing `@canopy/agent-transcript`, which re-exports these names.

import type { AgentProviderType } from '../agent-providers';
import type { ChatModel } from '../chat-models';
import type { AgentExecutionHarness } from '../models';
import type { ChatTabPluginSelections } from '../plugins/selections';
import type { ClaudeConnectorAvailability } from '../remote-control/shell/claude-connector-availability';
import type { SharedRunMetadata } from '../runs';

/** Compact reference to a chat that contributes to a worktree badge. */
export interface WorktreeChatBadgeChatRef {
  chatId: string;
  title?: string;
  providerType?: AgentProviderType;
  /** Short last-agent-response snippet for the unread hover popover. */
  preview?: string;
  /** Set when the user marked the chat unread themselves. */
  markedUnread?: boolean;
}

export interface CoworkWorkEntrySummary {
  version: 1;
  /** Nanosecond mtime of the chat-tabs file used to derive this projection. */
  sourceMtimeNs?: string;
  /** Derived title before applying the registry row's rename override. */
  title: string;
  lastMessageAt?: string;
  providerType?: AgentProviderType;
  chatCount: number;
  sharedRun?: SharedRunMetadata;
  unreadChats?: WorktreeChatBadgeChatRef[];
  /**
   * Compact per-chat projection used by desktop/Portal shell snapshots. This
   * deliberately excludes messages so startup never decodes every transcript.
   */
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
  model?: ChatModel;
  unread?: boolean;
  /**
   * The chat's normalized plugin selections, empty when nothing is selected.
   * Absent on summaries written before selections were projected.
   */
  pluginSelections?: ChatTabPluginSelections;
}
