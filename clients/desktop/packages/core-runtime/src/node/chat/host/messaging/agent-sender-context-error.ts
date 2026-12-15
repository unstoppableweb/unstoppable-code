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

/** A fail-closed refusal while capturing or revalidating trusted sender context. */
export class AgentSenderContextError extends Error {
  constructor(
    readonly code: AgentSenderContextErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AgentSenderContextError';
  }
}
