/**
 * Shared web-authentication communication contracts (Transport plan).
 *
 * The browser-safe account settings contracts (provider ids, account API
 * routes, request/response shapes, guards and error strings) now live in
 * `@canopy/protocol/settings` so hosted settings on desktop and web share one
 * definition. This module re-exports them so existing web imports keep
 * working, and keeps the web-only pieces: the callbackURL rule, auth
 * navigation routes, the sign-in CTA label, and cookie/header names.
 *
 * Everything here is isomorphic (no Node-only or browser-only APIs) so it can be
 * imported from server route handlers, middleware, and client components alike.
 */

import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import {
  BETTER_AUTH_SECURE_SESSION_COOKIE,
  BETTER_AUTH_SESSION_COOKIE,
} from '@/lib/better-auth-session-cookies';

// Re-export the shared callbackURL rule so a single import surfaces the whole
// contract to consumers (Contract C).
export { CALLBACK_URL_PARAM, sanitizeCallbackURL };

export {
  SOCIAL_PROVIDER_IDS,
  UD_PROVIDER_ID,
  SSO_SERVER_PROVIDER_ID,
  CREDENTIAL_PROVIDER_ID,
  AUTH_SOURCE_LABELS,
  isKnownAuthProviderId,
  authSourceLabel,
  CHAT_PAGE,
  TWO_FACTOR_INVALID_CODE_ERROR,
  isAuthSourcesResponse,
  isOkResponse,
  LAST_AUTH_SOURCE_ERROR,
  SET_PASSWORD_ERROR,
  PASSWORD_COMPROMISED_CODE,
  PASSWORD_COMPROMISED_ERROR,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
  PROFILE_NAME_MAX_LENGTH,
  ALLOWED_AVATAR_MIME_TYPES,
  MAX_AVATAR_UPLOAD_BYTES,
  isAllowedAvatarMimeType,
  UPDATE_PROFILE_ERROR,
  AVATAR_UPLOAD_ERROR,
  AVATAR_COMMIT_ERROR,
  AVATAR_MODERATION_ERROR,
  AUTH_GATE_ERRORS,
  TWO_FACTOR_REQUIRED_ERROR,
  ACCOUNT_API_ROUTES,
  PROFILE_PUBLIC_PATH,
  ACCOUNT_PUBLIC_PROFILE_PATH,
  ORG_MEMBER_PROFILE_API_ROUTES,
  UPDATE_PUBLIC_PROFILE_ERROR,
  USERNAME_TAKEN_ERROR,
  USERNAME_INVALID_ERROR,
  CANOPY_PLAN_TIER_LABELS,
  type CanopyPlanTier,
  type SocialLink,
  type SocialProviderId,
  type UdProviderId,
  type SsoServerProviderId,
  type LoginButtonProviderId,
  type CredentialProviderId,
  type KnownAuthProviderId,
  type AuthProviderId,
  type OkResponse,
  type ApiErrorResponse,
  type TwoFactorSessionPurpose,
  type TwoFactorSessionRequest,
  type TwoFactorSessionResponse,
  type AuthSource,
  type AuthSourcesUser,
  type AuthSourcesResponse,
  type DeleteAuthSourceRequest,
  type SetPasswordRequest,
  type SetPasswordResponse,
  type AllowedAvatarMimeType,
  type UpdateProfileRequest,
  type UpdateProfileResponse,
  type AvatarUploadUrlRequest,
  type AvatarUploadUrlResponse,
  type AvatarCommitRequest,
  type AvatarCommitResponse,
  type PublicProfileSettings,
  type UpdatePublicProfileRequest,
  type PublicProfileSettingsResponse,
  type UsernameUnavailableReason,
  type UsernameAvailabilityResponse,
} from '@canopy/protocol/settings/account';

/** Resolve an internal auth return path against the browser's frontend origin. */
export function absoluteFrontendAuthCallback(
  path: string,
  frontendOrigin: string,
): string {
  return new URL(path, frontendOrigin).toString();
}

/** Better Auth client `twoFactorPage` target (Contract A). */
export const TWO_FACTOR_PAGE = '/two-factor';

/* -------------------------------------------------------------------------- */
/* Canonical auth CTA copy                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The one canonical label for the "start authenticating" action.
 *
 * `docs/ux-writing/sign-in.md` locks the verb form to `Log in` (sentence case,
 * two words); the noun/adjective form is `login` ("Login methods"). The
 * designer chose `Log in` over the earlier `Sign in` (Daniil, 2026-12-02:
 * "Use Log in"); `Sign up` is unchanged. `Sign in`, `Log In`, and a bare
 * `Login` are never button copy.
 *
 * Every `apps/web` header imports this instead of typing the string, so a new
 * header cannot quietly reintroduce a variant the way the generic and
 * Unstoppable ones previously diverged. Other web CTAs (the login page, the
 * auth layout, the login dialog) still carry their own literals and rely on
 * the check below. `pnpm run copy:check-sign-in` is the
 * enforcement backstop for the literals this constant does not cover (including
 * the desktop renderer, which deliberately keeps its own literals rather than
 * taking a cross-package dependency for one two-word string).
 */
export const LOG_IN_LABEL = 'Log in';

/* -------------------------------------------------------------------------- */
/* Route & navigation paths (Contracts B & C)                                 */
/* -------------------------------------------------------------------------- */

/** Client-facing navigation routes participating in the auth flow (Contract C). */
export const AUTH_NAV_ROUTES = {
  login: '/login',
  authComplete: '/auth-complete',
  twoFactor: TWO_FACTOR_PAGE,
  account: '/account',
} as const;

/** App-owned fallback for errors raised before Better Auth reads OAuth state. */
export const OAUTH_ERROR_CALLBACK_URL = `${AUTH_NAV_ROUTES.login}?error=oauth`;

/**
 * Build the `/auth-complete?callbackURL=<encoded target>` URL that funnels a
 * completed sign-in through the server-side landing decision (Contract C).
 *
 * Every terminal sign-in navigation (OAuth, email/password, and the 2FA gate)
 * routes through this single chokepoint so `/auth-complete` can interpose the
 * 2FA gate and the team-landing override server-side, before paint. The
 * sanitized internal target travels as a nested `callbackURL` query value.
 */
export function buildAuthCompleteUrl(target: string): string {
  return `${AUTH_NAV_ROUTES.authComplete}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
    target,
  )}`;
}

/* -------------------------------------------------------------------------- */
/* Contract D — Cookies                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Custom 2FA completion cookie (Contract D). HttpOnly and HMAC-signed
 * server-side against the user id. Session completion cookies are also bound to
 * the post-verification session token; trusted-device cookies instead rely on
 * the signed user id plus the 30-day server-side age check.
 */
export const TWO_FACTOR_VERIFIED_COOKIE = 'canopy.two_factor_verified';

/**
 * Header a bearer (mobile) client sends to present the 2FA proof it received at
 * mobile OAuth token exchange. Bearer requests carry no cookies, so the proof —
 * the same signed value as {@link TWO_FACTOR_VERIFIED_COOKIE}, bound to the
 * bearer session token — travels in this header instead.
 */
export const TWO_FACTOR_VERIFIED_HEADER = 'x-two-factor-verified';

/**
 * Max-Age (seconds) for the completion cookie when "trust this device" is
 * selected; otherwise it is a session cookie (Contract D).
 */
export const TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Better Auth cookies referenced by the flow (Contract D). The frontend does not
 * set these; they inform proxy/middleware and route behavior. The `Secure`
 * variants are used when `NODE_ENV === 'production'`.
 */
export const BETTER_AUTH_COOKIES = {
  /** Full session cookie. */
  sessionToken: BETTER_AUTH_SESSION_COOKIE,
  /** Full session cookie (production `__Secure-` prefix). */
  sessionTokenSecure: BETTER_AUTH_SECURE_SESSION_COOKIE,
  /** Temporary cookie set after a credential sign-in for a 2FA user. */
  twoFactor: 'better-auth.two_factor',
  /** Temporary 2FA cookie (production `__Secure-` prefix). */
  twoFactorSecure: '__Secure-better-auth.two_factor',
} as const;
