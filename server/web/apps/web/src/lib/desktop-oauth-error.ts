/**
 * Error thrown by desktop OAuth / guest auth service flows. Extracted into its
 * own module so leaf services (e.g. `guest-auth-service`) can throw it without
 * importing `desktop-oauth-service`, which would create an import cycle.
 */
export class DesktopOAuthServiceError extends Error {
  constructor(
    public readonly status: 400 | 403,
    message: string,
    public readonly reason: DesktopOAuthServiceErrorReason = 'service_error',
  ) {
    super(message);
    this.name = 'DesktopOAuthServiceError';
  }
}

export type DesktopOAuthServiceErrorReason =
  | 'state_required'
  | 'state_too_long'
  | 'code_challenge_required'
  | 'code_challenge_too_long'
  | 'unsupported_code_challenge_method'
  | 'invalid_redirect_uri'
  | 'client_name_required'
  | 'client_name_too_long'
  | 'authorization_code_required'
  | 'code_verifier_required'
  | 'code_verifier_invalid'
  | 'code_not_found'
  | 'code_consumed'
  | 'code_expired'
  | 'redirect_uri_mismatch'
  | 'pkce_mismatch'
  | 'code_consumption_race'
  | 'user_inactive'
  | 'client_device_id_required'
  | 'client_device_id_too_long'
  | 'sign_up_closed'
  | 'service_error';
