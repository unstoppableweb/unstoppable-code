import type {
  AutoResumeMetadata,
  ToolInterruption,
} from '@canopy/protocol/remote-control/shell';
import type {
  AgentUsage,
  ChatWatcherFiredInfo,
  CodexAgentState,
  DelegatedAgentCallBlock,
  PersistedChatBlock,
  PersistedUserMessageSource,
  PersistedToolOutputReference,
  PersistedVisualReference,
} from './types';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';

export type ToolResult = {
  output: string;
  messageId?: string;
  toolUseId?: string;
  fullOutputRef?: PersistedToolOutputReference;
  visualRef?: PersistedVisualReference;
  outputTruncated?: true;
  isError: boolean;
  interruption?: ToolInterruption;
  authFailure?: AuthDependencyFailure;
  authFailures?: AuthDependencyFailure[];
};

interface DisplayBlockProvenance {
  isSystemMessage?: boolean;
}

export type DisplayBlock = (
  | Exclude<
      PersistedChatBlock,
      | { type: 'tool_use' }
      | { type: 'tool_result' }
      | { type: 'codex_agent_call' }
      | { type: 'delegated_agent_call' }
    >
  | (DelegatedAgentCallBlock & { subBlocks: DisplayBlock[] })
  | {
      type: 'tool_use';
      toolUseId: string;
      toolName: string;
      input: string;
      result?: ToolResult;
      resolvedRecipient?: string;
    }
  | {
      type: 'agent';
      toolUseId: string;
      subagentType: string;
      description: string;
      prompt: string;
      runInBackground: boolean;
      result?: ToolResult;
      taskOutputResult?: ToolResult;
      subBlocks: DisplayBlock[];
      usage?: AgentUsage;
    }
  | {
      type: 'workflow';
      toolUseId: string;
      workflowName: string;
      summary: string;
      runId?: string;
      transcriptDir?: string;
      result?: ToolResult;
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
      subBlocks: DisplayBlock[];
      usage?: AgentUsage;
    }
) &
  DisplayBlockProvenance;

export interface DisplayMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  blocks: DisplayBlock[];
  timestamp: number;
  attachmentPaths?: string[];
  inputMode?: 'typed' | 'voice';
  watcherFired?: ChatWatcherFiredInfo;
  agentSent?: AgentSentInfo;
  userMessageSource?: PersistedUserMessageSource;
  autoResume?: AutoResumeMetadata;
  cancelled?: true;
  silent?: true;
  silentInput?: 'person' | 'background';
}
