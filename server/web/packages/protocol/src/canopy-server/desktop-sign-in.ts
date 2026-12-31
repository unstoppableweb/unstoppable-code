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

export interface DesktopSignInOptions {
  version: typeof DESKTOP_SIGN_IN_OPTIONS_VERSION;
  providers: DesktopSignInProviderId[];
  emailPassword: boolean;
  signUpClosed: boolean;
}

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

export const DESKTOP_SIGN_IN_ERROR_CODES = [
  'access_denied',
  'provider_error',
  'provider_unavailable',
  'signup_closed',
  'account_pending',
  'account_inactive',
  'flow_expired',
  'invalid_flow',
  'invalid_credentials',
  'verification_required',
  'invalid_code',
  'code_expired',
  'password_rejected',
  'email_delivery_unavailable',
  'email_auth_unavailable',
  'rate_limited',
  'failed',
] as const;

export type DesktopSignInErrorCode =
  (typeof DESKTOP_SIGN_IN_ERROR_CODES)[number];

export function normalizeDesktopSignInErrorCode(
  value: unknown,
): DesktopSignInErrorCode {
  return DESKTOP_SIGN_IN_ERROR_CODES.find((code) => code === value) ?? 'failed';
}

export type DesktopSignInStepResponse =
  | { result: 'code'; code: string }
  | { result: 'two_factor_required'; challenge: string }
  | { result: 'verification_required' }
  | { result: 'ok' }
  | { error: DesktopSignInErrorCode; retryAfterSeconds?: number };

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

export type AccountSignInStepRequest =
  | { method: 'browser' }
  | { method: 'provider'; provider: DesktopSignInProviderId }
  | { method: 'email-sign-in'; email: string; password: string }
  | { method: 'email-sign-up'; email: string; password: string }
  | { method: 'email-verify'; email: string; code: string }
  | { method: 'email-request-reset'; email: string }
  | { method: 'email-reset'; email: string; code: string; password: string }
  | { method: 'two-factor'; code: string };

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
