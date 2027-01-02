import type { BotAction } from '../families/bots/actions';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type {
  ProjectAction,
  ProjectWriteAction,
} from '../families/projects/actions';
import type { AgentActionLimitsPort } from '../limits';
import type { AgentActionReceiptStore } from '../receipts';
import type { AgentActionResponse } from '../response';
import type { AgentActionCall } from '../surface/family';

export interface AgentProjectBotPort<H> {
  dispatch(
    action: ProjectAction | BotAction,
    call: AgentActionCall<H>,
  ): Promise<Omit<AgentActionResponse<string>, 'requestId'>>;
}

export interface AgentProjectWriteAttempt {
  idempotencyKey: string;
  uncertain: boolean;
  callerDepth: number;
}

export interface AgentProjectWrites<H> {
  receipts: AgentActionReceiptStore<H>;
  limits: AgentActionLimitsPort | null;
  callerDepth(call: AgentActionCall<H>): Promise<number>;
  write(
    action: ProjectWriteAction,
    call: AgentActionCall<H>,
    attempt: AgentProjectWriteAttempt,
  ): Promise<Omit<AgentActionResponse<string>, 'requestId'>>;
}

export type AgentProjectOwner =
  | { kind: 'personal' }
  | { kind: 'organization'; organizationId: string };

export interface AgentPipelineOriginChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface PipelineTrustedCaller {
  executionId: string;
  pipelineId?: string;
  stepId: string;
  owner: AgentProjectOwner;
  agentOrigin?: AgentPipelineOriginChat;
  botModeOrigins?: StoredBotModeOrigins;
}
