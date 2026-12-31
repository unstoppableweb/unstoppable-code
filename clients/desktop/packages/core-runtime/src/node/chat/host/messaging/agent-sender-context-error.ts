export type AgentSenderContextErrorCode =
  | 'not_found'
  | 'agent_origin_unavailable'
  | 'owner_boundary'
  | 'target_not_ready'
  | 'owner_context_unavailable'
  | 'advisor_access_disabled'
  | 'authorization_conflict'
  | 'validation_failed'
  | 'unsupported_action';

export class AgentSenderContextError extends Error {
  declare readonly cause?: unknown;

  constructor(
    readonly code: AgentSenderContextErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = 'AgentSenderContextError';
    if (cause !== undefined) this.cause = cause;
  }
}
