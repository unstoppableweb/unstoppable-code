import type { AgentAuditEventType } from '@canopy/desktop-shared/types';

export type CloudOAuthDiagnosticOutcome =
  | 'state_mismatch'
  | 'missing_code'
  | 'provider_error'
  | 'exchange_failed'
  | 'persist_failed'
  | 'commit_queue_timeout'
  | 'listener_failed'
  | 'browser_open_failed'
  | 'callback_failed'
  | 'timeout'
  | 'cancelled'
  | 'replaced'
  /** The server refused the attempt with a closed in-app code (CAN-10018). */
  | 'refused'
  /** The in-app provider flow could not be registered with the server. */
  | 'flow_create_failed'
  /** A second-factor or email step failed outside a server refusal. */
  | 'step_failed';

export type CloudOAuthDiagnosticStage =
  | 'start'
  | 'browser_opened'
  | 'callback_rejected'
  | 'callback_received'
  | 'exchange'
  | 'persist'
  | 'success'
  /** In-app provider flow registered; the browser opens next (CAN-10018). */
  | 'flow_created'
  /** The server asked for a second factor, entered in the desktop. */
  | 'two_factor_required'
  /** A direct (no browser) email or second-factor step. */
  | 'direct_step';

/**
 * How an in-app sign-in was started (CAN-10018). `browser` is the legacy
 * website consent flow; the rest are the in-app account screen's methods.
 */
export type CloudOAuthMethod =
  | 'browser'
  | 'google'
  | 'github'
  | 'sso-server'
  | 'email';

export type CloudOAuthFailureClass =
  | 'network_error'
  | 'http_error'
  | 'invalid_response';

export type CloudOAuthProviderError =
  | 'access_denied'
  | 'invalid_request'
  | 'invalid_scope'
  | 'server_error'
  | 'temporarily_unavailable'
  | 'unauthorized_client'
  | 'unsupported_response_type'
  | 'other';

export interface TranscriptIndexRecord {
  version: 1;
  projectId: string;
  worktreeId: string;
  entryId: string;
  eventType: AgentAuditEventType;
  startedAt: string;
  transcriptPath: string;
}
