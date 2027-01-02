export type AgentJson =
  | null
  | string
  | number
  | boolean
  | AgentJson[]
  | { [key: string]: AgentJson };

import type { AgentActionErrorCode } from '@canopy/protocol/agent-action-errors';

export type { AgentActionErrorCode };

export interface AgentActionError<TCode extends string = AgentActionErrorCode> {
  code: TCode;
  message: string;
  retryable?: boolean;
}

export interface AgentActionResponse<
  TCode extends string = AgentActionErrorCode,
> {
  requestId: string;
  ok: boolean;
  result?: AgentJson;
  error?: AgentActionError<TCode>;
  toolImageDataUrl?: string;
}
