/**
 * Serializable JSON-only value returned by agent actions. The strict shape
 * rules out classes, functions, dates, etc., so every host can transport
 * results without lossy conversion.
 */
export type AgentJson =
  | null
  | string
  | number
  | boolean
  | AgentJson[]
  | { [key: string]: AgentJson };

import type { AgentActionErrorCode } from '@canopy/protocol/agent-action-errors';

export type { AgentActionErrorCode };

/** Detailed error returned from a failed agent action dispatch. */
export interface AgentActionError<TCode extends string = AgentActionErrorCode> {
  code: TCode;
  message: string;
  /**
   * When `true`, the caller may retry the same action without changing the
   * payload (e.g. transient `surface_unavailable` while a panel is still
   * mounting). When omitted or `false`, the caller must update the action
   * or surface the error to the user.
   */
  retryable?: boolean;
}

export interface AgentActionResponse<
  TCode extends string = AgentActionErrorCode,
> {
  requestId: string;
  ok: boolean;
  result?: AgentJson;
  error?: AgentActionError<TCode>;
  /** Internal agent-tool transport image; adapters must not serialize it as text. */
  toolImageDataUrl?: string;
}
