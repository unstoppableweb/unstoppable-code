/**
 * Closed enum of error codes returned from agent action dispatches.
 * Consumers must use these exact strings — ad-hoc error code strings break
 * cross-layer recovery logic.
 */
export type AgentActionErrorCode =
  | 'invalid_payload'
  | 'invalid_target'
  | 'not_found'
  | 'unsupported_action'
  | 'stale_ui_state'
  | 'surface_unavailable'
  | 'execution_failed'
  | 'timeout'
  | 'read_only_source'
  | 'missing_capability'
  | 'authentication_failed'
  | 'authorization_conflict'
  | 'validation_failed'
  | 'quota_exceeded'
  | 'in_progress'
  | 'idempotency_conflict'
  | 'stale_content_hash'
  | 'navigation_failed'
  | 'advisor_access_disabled'
  | 'owner_context_unavailable'
  | 'cursor_expired'
  | 'cursor_context_changed'
  | 'unsupported_filter'
  | 'scan_budget_exceeded'
  | 'unknown_bot'
  /** A managed delegation child's grant does not allow the action. */
  | 'policy_blocked';
