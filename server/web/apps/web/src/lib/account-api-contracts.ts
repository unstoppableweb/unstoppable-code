import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import {
  BETTER_AUTH_SECURE_SESSION_COOKIE,
  BETTER_AUTH_SESSION_COOKIE,
} from '@/lib/better-auth-session-cookies';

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

export function absoluteFrontendAuthCallback(
  path: string,
  frontendOrigin: string,
): string {
  return new URL(path, frontendOrigin).toString();
}

export const TWO_FACTOR_PAGE = '/two-factor';

export const LOG_IN_LABEL = 'Log in';

export const AUTH_NAV_ROUTES = {
  login: '/login',
  authComplete: '/auth-complete',
  twoFactor: TWO_FACTOR_PAGE,
  account: '/account',
} as const;

export const OAUTH_ERROR_CALLBACK_URL = `${AUTH_NAV_ROUTES.login}?error=oauth`;

export function buildAuthCompleteUrl(target: string): string {
  return `${AUTH_NAV_ROUTES.authComplete}?${CALLBACK_URL_PARAM}=${encodeURIComponent(
    target,
  )}`;
}

export const TWO_FACTOR_VERIFIED_COOKIE = 'canopy.two_factor_verified';

export const TWO_FACTOR_VERIFIED_HEADER = 'x-two-factor-verified';

export const TWO_FACTOR_VERIFIED_TRUST_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export const BETTER_AUTH_COOKIES = {
  sessionToken: BETTER_AUTH_SESSION_COOKIE,
  sessionTokenSecure: BETTER_AUTH_SECURE_SESSION_COOKIE,
  twoFactor: 'better-auth.two_factor',
  twoFactorSecure: '__Secure-better-auth.two_factor',
} as const;
