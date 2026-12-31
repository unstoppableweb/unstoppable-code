import type { AgentActionCall } from '../surface/family';

export interface AgentChatControlTarget {
  chatId: string;
  worktreeId: string | null;
  idempotencyKey: string;
}

export interface AgentChatInterruptResult {
  chatId: string;
  interrupted: boolean;
}

export interface AgentChatCancelResult extends AgentChatInterruptResult {
  cancelledQueued: number;
}

export interface AgentChatArchiveResult {
  chatId: string;
  archived: boolean;
}

export interface AgentChatControlPort<H> {
  interrupt(
    target: AgentChatControlTarget,
    call: AgentActionCall<H>,
  ): Promise<AgentChatInterruptResult>;
  cancel(
    target: AgentChatControlTarget,
    call: AgentActionCall<H>,
  ): Promise<AgentChatCancelResult>;
  archive(
    target: AgentChatControlTarget,
    call: AgentActionCall<H>,
  ): Promise<AgentChatArchiveResult>;
}
