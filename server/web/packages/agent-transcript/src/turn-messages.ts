import type { ApprovalSafetyDeniedInfo } from '@canopy/protocol/approvals';
import type {
  ChatWatcherFiredInfo,
  ToolInterruption,
  TurnOutcomeCounts,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type {
  AccountProxySwitchBlock,
  AgentUsage,
  ClaudeModsSkippedBlock,
  ClaudeTerminalSyncWarningBlock,
  SessionRestartInfoBlock,
  CodexAgentState,
  CompactionInfoBlock,
  FileReference,
  LiveShareCommentBlock,
  LiveSharePresenceBlock,
  PersistedChatBlock,
  PersistedUserMessageSource,
  VoiceTurnBlock,
} from './types';
import type { ChangedFileInfo, TurnDiffTreeRef } from './changed-files';

export interface TurnToolResult {
  output: string;
  isError: boolean;
  interruption?: ToolInterruption;
}

export type TurnBlock =
  | ApprovalSafetyDeniedInfo
  | (Extract<PersistedChatBlock, { type: 'delegated_agent_call' }> & {
      subBlocks: TurnBlock[];
    })
  | Extract<PersistedChatBlock, { type: 'text' }>
  | Extract<PersistedChatBlock, { type: 'mcp_activation' }>
  | { type: 'file_references'; references: FileReference[] }
  | { type: 'image'; path: string; alt: string }
  | { type: 'thinking'; text: string }
  | {
      type: 'tool_use';
      toolUseId: string;
      toolName: string;
      input: string;
      result?: TurnToolResult;
    }
  | {
      type: 'turn_timer';
      turnId?: string;
      userMessageId?: string;
      outcome?: 'completed' | 'cancelled' | 'failed';
      startedAt?: number;
      pausedAt?: number | null;
      resumedAt?: number | null;
      pauseOwnerIds?: string[];
      accumulatedPausedDurationMs?: number;
      completedAt: number | null;
    }
  | { type: 'hook_info'; triggerName: string; timestamp: number }
  | Extract<PersistedChatBlock, { type: 'wake_boundary' }>
  | { type: 'automation_info'; activityName?: string; timestamp: number }
  | VoiceTurnBlock
  | LiveShareCommentBlock
  | LiveSharePresenceBlock
  | CompactionInfoBlock
  | ClaudeTerminalSyncWarningBlock
  | SessionRestartInfoBlock
  | AccountProxySwitchBlock
  | ClaudeModsSkippedBlock
  | {
      type: 'rebase_resolution_info';
      kind: 'rebase_conflict' | 'stash_pop_conflict';
      repoName: string;
      branchName: string;
      timestamp: number;
    }
  | {
      type: 'builtin_gh_chat_info';
      kind:
        | 'merge_conflict'
        | 'review_comment_triage'
        | 'ci_check_fix'
        | 'merge_queue';
      repoName?: string;
      branchName?: string;
      timestamp: number;
    }
  | { type: 'pending_setup_info'; timestamp: number }
  | {
      type: 'approval_resolution_info';
      timestamp: number;
      resolvedBy: 'mode-change';
      mode: 'ask' | 'auto' | 'full-access';
      previousMode?: 'ask' | 'auto' | 'full-access';
      titles: string[];
    }
  | {
      type: 'revert_info';
      timestamp: number;
      revertedFromMessageId: string;
      revertedFromTimestamp: number;
      files: ChangedFileInfo[];
      totalInsertions: number;
      totalDeletions: number;
      treeRefs?: TurnDiffTreeRef[];
      attachmentPath?: string;
    }
  | {
      type: 'agent';
      toolUseId: string;
      subagentType: string;
      description: string;
      prompt: string;
      runInBackground: boolean;
      result?: TurnToolResult;
      taskOutputResult?: TurnToolResult;
      subBlocks: TurnBlock[];
      usage?: AgentUsage;
    }
  | {
      type: 'workflow';
      toolUseId: string;
      workflowName: string;
      summary: string;
      runId?: string;
      transcriptDir?: string;
      result?: TurnToolResult;
    }
  | {
      type: 'codex_agent';
      agentBlockId: string;
      callId: string;
      status: string;
      senderThreadId: string;
      receiverThreadIds: string[];
      prompt: string;
      description: string;
      displayName: string;
      model?: string;
      reasoningEffort?: string;
      agentsStates: Record<string, CodexAgentState>;
      subBlocks: TurnBlock[];
      usage?: AgentUsage;
    };

export interface TurnMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  blocks: TurnBlock[];
  timestamp: number;
  watcherFired?: ChatWatcherFiredInfo;
  agentSent?: AgentSentInfo;
  userMessageSource?: PersistedUserMessageSource;
  silent?: true;
  silentInput?: 'person' | 'background';
}

export interface TurnGroup {
  kind: 'turn-group';
  userMessage: TurnMessage;
  assistantMessages: TurnMessage[];
  timerMessage: TurnMessage;
  isComplete: boolean;
  foldedTimerIds?: readonly string[];
}

export interface StandaloneTurnMessage {
  kind: 'standalone';
  message: TurnMessage;
}

export type TurnGroupOrMessage = TurnGroup | StandaloneTurnMessage;

export interface TurnOutcomeStep {
  toolUseId: string;
  outcome: keyof TurnOutcomeCounts;
}
