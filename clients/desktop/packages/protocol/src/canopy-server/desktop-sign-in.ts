/**
 * In-app desktop sign-in wire contract (CAN-10018).
 *
 * The web server produces these shapes from `/api/v1/desktop-auth/*`; desktop
 * main consumes them and projects a credential-free subset to the renderer and
 * the shared account screen. Nothing here ever carries a credential, an
 * authorization code, a PKCE verifier, a guest-link ticket, or a password.
 *
 * Capability contract: a server that answers `GET /api/v1/desktop-auth/options`
 * with `version: 1` supports every endpoint below. Any other answer (404, an
 * error, an unknown version) means the desktop keeps the legacy browser login
 * through the `/desktop-auth` consent page, which old and new servers both keep.
 */

/** Wire ids of the identity providers the desktop can start directly. */
export const DESKTOP_SIGN_IN_PROVIDER_IDS = [
  'google',
  'github',
  'sso-server',
] as const;

export type DesktopSignInProviderId =
  (typeof DESKTOP_SIGN_IN_PROVIDER_IDS)[number];

export function isDesktopSignInProviderId(
  value: unknown,
): value is DesktopSignInProviderId {
  return (
    typeof value === 'string' &&
    DESKTOP_SIGN_IN_PROVIDER_IDS.some((id) => id === value)
  );
}

export const DESKTOP_SIGN_IN_OPTIONS_VERSION = 1;

/** `GET /api/v1/desktop-auth/options`. */
export interface DesktopSignInOptions {
  version: typeof DESKTOP_SIGN_IN_OPTIONS_VERSION;
  /** Configured providers, in display order. `[]` means none. */
  providers: DesktopSignInProviderId[];
  /** Email and password sign-in, sign-up, verification and reset. */
  emailPassword: boolean;
  /** New accounts need an invite; the desktop cannot carry one. */
  signUpClosed: boolean;
}

/**
 * Parses an options body defensively. Returns `null` for anything that is not
 * a version-1 body, which the desktop treats as "legacy server".
 */
export function parseDesktopSignInOptions(
  value: unknown,
): DesktopSignInOptions | null {
  if (typeof value !== 'object' || value === null) return null;
  if (
    !('version' in value) ||
    value.version !== DESKTOP_SIGN_IN_OPTIONS_VERSION
  )
    return null;
  const providers =
    'providers' in value && Array.isArray(value.providers)
      ? value.providers.filter(isDesktopSignInProviderId)
      : [];
  return {
    version: DESKTOP_SIGN_IN_OPTIONS_VERSION,
    providers: Array.from(new Set(providers)),
    emailPassword: 'emailPassword' in value && value.emailPassword === true,
    signUpClosed: 'signUpClosed' in value && value.signUpClosed === true,
  };
}

/**
 * Closed vocabulary of outcomes the server reports for an in-app sign-in step.
 * Values the desktop does not recognise are read as `failed`.
 */
export const DESKTOP_SIGN_IN_ERROR_CODES = [
  /** The person backed out at the identity provider. */
  'access_denied',
  /** The identity provider refused or failed for another reason. */
  'provider_error',
  /** This provider is not configured on the server. */
  'provider_unavailable',
  /** Sign-up needs an invite and the account does not exist yet. */
  'signup_closed',
  /** The account exists but is waiting for access. */
  'account_pending',
  /** The account is deactivated. */
  'account_inactive',
  /** The attempt expired, was used already, or was cancelled. */
  'flow_expired',
  /** Browser session or flow binding could not be proven. */
  'invalid_flow',
  /** Email or password is wrong. */
  'invalid_credentials',
  /** The email address has not been verified yet. */
  'verification_required',
  /** A code (email or second factor) is wrong. */
  'invalid_code',
  /** A code expired; ask for a new one. */
  'code_expired',
  /** The password is too short, too long, or found in a breach. */
  'password_rejected',
  /** The server could not send the email code. */
  'email_delivery_unavailable',
  /** Email and password sign-in is off on this server. */
  'email_auth_unavailable',
  /** Too many attempts. */
  'rate_limited',
  /** Anything else. */
  'failed',
] as const;

export type DesktopSignInErrorCode =
  (typeof DESKTOP_SIGN_IN_ERROR_CODES)[number];

export function normalizeDesktopSignInErrorCode(
  value: unknown,
): DesktopSignInErrorCode {
  return DESKTOP_SIGN_IN_ERROR_CODES.find((code) => code === value) ?? 'failed';
}

/**
 * Body of every `POST /api/v1/desktop-auth/email/*` and
 * `/api/v1/desktop-auth/two-factor` answer. `code` is a one-time desktop
 * authorization code for the ordinary token exchange and stays in desktop
 * main; `challenge` likewise. Neither is ever handed to the renderer.
 */
export type DesktopSignInStepResponse =
  | { result: 'code'; code: string }
  | { result: 'two_factor_required'; challenge: string }
  | { result: 'verification_required' }
  | { result: 'ok' }
  | { error: DesktopSignInErrorCode; retryAfterSeconds?: number };

/** Parses a step body; anything malformed becomes `{ error: 'failed' }`. */
export function parseDesktopSignInStepResponse(
  value: unknown,
): DesktopSignInStepResponse {
  if (typeof value !== 'object' || value === null) return { error: 'failed' };
  if ('error' in value) {
    const retryAfterSeconds =
      'retryAfterSeconds' in value &&
      typeof value.retryAfterSeconds === 'number' &&
      Number.isFinite(value.retryAfterSeconds) &&
      value.retryAfterSeconds > 0
        ? Math.ceil(value.retryAfterSeconds)
        : undefined;
    return {
      error: normalizeDesktopSignInErrorCode(value.error),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  }
  if (!('result' in value)) return { error: 'failed' };
  switch (value.result) {
    case 'code':
      return 'code' in value && typeof value.code === 'string' && value.code
        ? { result: 'code', code: value.code }
        : { error: 'failed' };
    case 'two_factor_required':
      return 'challenge' in value &&
        typeof value.challenge === 'string' &&
        value.challenge
        ? { result: 'two_factor_required', challenge: value.challenge }
        : { error: 'failed' };
    case 'verification_required':
      return { result: 'verification_required' };
    case 'ok':
      return { result: 'ok' };
    default:
      return { error: 'failed' };
  }
}

/**
 * One step the in-app account screen asks its host to run (CAN-10018). The
 * desktop host sends it to desktop main over IPC. Passwords and codes travel
 * only for the request; nothing is stored or echoed back.
 */
export type AccountSignInStepRequest =
  | { method: 'browser' }
  | { method: 'provider'; provider: DesktopSignInProviderId }
  | { method: 'email-sign-in'; email: string; password: string }
  | { method: 'email-sign-up'; email: string; password: string }
  | { method: 'email-verify'; email: string; code: string }
  | { method: 'email-request-reset'; email: string }
  | { method: 'email-reset'; email: string; code: string; password: string }
  | { method: 'two-factor'; code: string };

/**
 * Whether a step can sign someone in. Sign-up, verification and reset steps
 * can't, so hosts skip sign-in preparation (guest linking, superseding a
 * saved key) for them.
 */
export function accountSignInStepSignsIn(
  request: AccountSignInStepRequest,
): request is Extract<
  AccountSignInStepRequest,
  { method: 'browser' | 'provider' | 'email-sign-in' | 'two-factor' }
> {
  return (
    request.method === 'browser' ||
    request.method === 'provider' ||
    request.method === 'email-sign-in' ||
    request.method === 'two-factor'
  );
}
