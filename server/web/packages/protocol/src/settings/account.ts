import type { CanopyPlanTier, SocialLink } from '../profile/index';

export type { CanopyPlanTier, SocialLink } from '../profile/index';

export const SOCIAL_PROVIDER_IDS = ['google', 'github'] as const;

export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export const UD_PROVIDER_ID = 'unstoppable-domains' as const;

export type UdProviderId = typeof UD_PROVIDER_ID;

export const SSO_SERVER_PROVIDER_ID = 'sso-server' as const;

export type SsoServerProviderId = typeof SSO_SERVER_PROVIDER_ID;

export type LoginButtonProviderId =
  | SocialProviderId
  | UdProviderId
  | SsoServerProviderId;

export const CREDENTIAL_PROVIDER_ID = 'credential';

export type CredentialProviderId = typeof CREDENTIAL_PROVIDER_ID;

export type KnownAuthProviderId =
  | SocialProviderId
  | CredentialProviderId
  | UdProviderId
  | SsoServerProviderId;

type LooseString = string & Record<never, never>;

export type AuthProviderId = KnownAuthProviderId | LooseString;

export const AUTH_SOURCE_LABELS: Record<KnownAuthProviderId, string> = {
  google: 'Google',
  github: 'GitHub',
  credential: 'Email and password',
  [UD_PROVIDER_ID]: 'Unstoppable Domains',
  [SSO_SERVER_PROVIDER_ID]: 'Single Sign-On',
};

export function isKnownAuthProviderId(
  providerId: string,
): providerId is KnownAuthProviderId {
  return Object.prototype.hasOwnProperty.call(AUTH_SOURCE_LABELS, providerId);
}

export function authSourceLabel(providerId: AuthProviderId): string {
  return isKnownAuthProviderId(providerId)
    ? AUTH_SOURCE_LABELS[providerId]
    : providerId;
}

export const CHAT_PAGE = '/chat';

export interface OkResponse {
  ok: true;
}

export interface ApiErrorResponse {
  error: string;
}

export type TwoFactorSessionPurpose = 'login' | 'setup';

export interface TwoFactorSessionRequest {
  code: string;
  trustDevice?: boolean;
  purpose?: TwoFactorSessionPurpose;
}

export type TwoFactorSessionResponse = OkResponse;

export const TWO_FACTOR_INVALID_CODE_ERROR = 'Invalid verification code';

export interface AuthSource {
  providerId: AuthProviderId;
  accountId: string;
  label: string;
  linkedAt: string;
  canUnlink: boolean;
}

export interface AuthSourcesUser {
  name: string;
  email: string;
  twoFactorEnabled: boolean;
}

export interface AuthSourcesResponse {
  user: AuthSourcesUser;
  sources: AuthSource[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAuthSource(value: unknown): value is AuthSource {
  return (
    isRecord(value) &&
    typeof value.providerId === 'string' &&
    typeof value.accountId === 'string' &&
    typeof value.label === 'string' &&
    typeof value.linkedAt === 'string' &&
    typeof value.canUnlink === 'boolean'
  );
}

function isAuthSourcesUser(value: unknown): value is AuthSourcesUser {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.email === 'string' &&
    typeof value.twoFactorEnabled === 'boolean'
  );
}

export function isAuthSourcesResponse(
  value: unknown,
): value is AuthSourcesResponse {
  return (
    isRecord(value) &&
    isAuthSourcesUser(value.user) &&
    Array.isArray(value.sources) &&
    value.sources.every(isAuthSource)
  );
}

export function isOkResponse(value: unknown): value is OkResponse {
  return isRecord(value) && value.ok === true;
}

export interface DeleteAuthSourceRequest {
  accountId?: string;
}

export const LAST_AUTH_SOURCE_ERROR =
  'Add another sign-in method before removing this one.';

export interface SetPasswordRequest {
  newPassword: string;
}

export type SetPasswordResponse = OkResponse;

export const SET_PASSWORD_ERROR = 'Unable to set password.';

export const PASSWORD_COMPROMISED_CODE = 'PASSWORD_COMPROMISED';

export const PASSWORD_COMPROMISED_ERROR =
  'This is a commonly used password. Attackers try these first, so choose a different one.';

export const PASSWORD_MIN_LENGTH = 12;

export const PASSWORD_MAX_LENGTH = 128;

export const PROFILE_NAME_MIN_LENGTH = 1;

export const PROFILE_NAME_MAX_LENGTH = 256;

export const ALLOWED_AVATAR_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
] as const;

export type AllowedAvatarMimeType = (typeof ALLOWED_AVATAR_MIME_TYPES)[number];

export const MAX_AVATAR_UPLOAD_BYTES = 5 * 1024 * 1024;

export function isAllowedAvatarMimeType(
  value: unknown,
): value is AllowedAvatarMimeType {
  return (
    typeof value === 'string' &&
    ALLOWED_AVATAR_MIME_TYPES.some((mime) => mime === value)
  );
}

export interface UpdateProfileRequest {
  name?: string;
  image?: null;
}

export interface UpdateProfileResponse {
  name: string;
  image: string | null;
}

export const UPDATE_PROFILE_ERROR = 'Unable to update profile.';

export interface AvatarUploadUrlRequest {
  mimeType: AllowedAvatarMimeType;
  size: number;
}

export interface AvatarUploadUrlResponse {
  filePath: string;
  uploadUrl: string;
}

export const AVATAR_UPLOAD_ERROR = 'Unable to prepare avatar upload.';

export interface AvatarCommitRequest {
  filePath: string;
}

export interface AvatarCommitResponse {
  image: string;
}

export const AVATAR_COMMIT_ERROR = 'Unable to save avatar.';

export const AVATAR_MODERATION_ERROR = 'This image did not pass moderation.';

export const AUTH_GATE_ERRORS = {
  unauthorized: 'Unauthorized',
  inactive: 'User account is not active',
  twoFactorRequired: 'Two-factor verification required',
} as const;

export const TWO_FACTOR_REQUIRED_ERROR = AUTH_GATE_ERRORS.twoFactorRequired;

export const ACCOUNT_API_ROUTES = {
  twoFactorSession: '/account/two-factor/session',
  authSources: '/account/auth-sources',
  authSource: (providerId: string): string =>
    `/account/auth-sources/${encodeURIComponent(providerId)}`,
  password: '/account/password',
  profile: '/account/profile',
  avatarUploadUrl: '/account/profile/avatar/upload-url',
  avatarCommit: '/account/profile/avatar/commit',
  publicProfile: '/account/public-profile',
  publicProfileUsernameAvailability:
    '/account/public-profile/username-availability',
  publicProfileArtifacts: '/account/public-profile/artifacts',
  publicProfileArtifact: (kind: string, sourceId: string): string =>
    `/account/public-profile/artifacts/${encodeURIComponent(
      kind,
    )}/${encodeURIComponent(sourceId)}`,
} as const;

export const PROFILE_PUBLIC_PATH = (username: string): string =>
  `/profile/${encodeURIComponent(username)}`;

export const ACCOUNT_PUBLIC_PROFILE_PATH = '/account/profile';

export function ORG_MEMBER_PROFILE_API_ROUTES(
  orgId: string,
  userId: string,
): {
  profile: string;
  avatarUploadUrl: string;
  avatarCommit: string;
} {
  const base = `/account/organizations/${encodeURIComponent(
    orgId,
  )}/members/${encodeURIComponent(userId)}/profile`;
  return {
    profile: base,
    avatarUploadUrl: `${base}/avatar/upload-url`,
    avatarCommit: `${base}/avatar/commit`,
  };
}

export interface PublicProfileSettings {
  username: string | null;
  enabled: boolean;
  bio: string | null;
  links: SocialLink[];
  showCost: boolean;
  showHeatmap: boolean;
}

export interface UpdatePublicProfileRequest {
  username?: string;
  enabled?: boolean;
  bio?: string | null;
  links?: SocialLink[];
  showCost?: boolean;
  showHeatmap?: boolean;
}

export interface PublicProfileSettingsResponse {
  settings: PublicProfileSettings | null;
}

export type UsernameUnavailableReason = 'invalid' | 'reserved' | 'taken';

export interface UsernameAvailabilityResponse {
  available: boolean;
  reason?: UsernameUnavailableReason;
}

export const UPDATE_PUBLIC_PROFILE_ERROR = 'Unable to update your profile.';
export const USERNAME_TAKEN_ERROR = 'That username is already taken.';
export const USERNAME_INVALID_ERROR = 'That username cannot be used.';

export const CANOPY_PLAN_TIER_LABELS: Record<CanopyPlanTier, string> = {
  free: 'Free',
  individual: 'Individual',
  business: 'Business',
};

export type UserApiKeySource =
  | 'MANUAL'
  | 'OAUTH_DESKTOP'
  | 'GUEST'
  | 'SERVICE_ACCOUNT'
  | 'COWORK_SESSION';

export interface UserApiKeyListItem {
  id: string;
  name: string;
  source: UserApiKeySource;
  createdIp: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface UserApiKeyCreateResponse {
  userApiKey: UserApiKeyListItem;
  token: string;
}

export interface NotificationPreferences {
  pushEnabled: boolean;
}

export const PERSONAL_PROJECT_CATALOG_API_PATH = '/account/projects/personal';

export interface PersonalCatalogProject {
  id: string;
  name: string;
  kind: 'CODE' | 'COWORK';
  updatedAt: string;
  online: boolean;
}

export interface PersonalCatalogResponse {
  projects: PersonalCatalogProject[];
}

export interface PersonalCatalogRemovalResponse {
  catalogGeneration: number;
}
