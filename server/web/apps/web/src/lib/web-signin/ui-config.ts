import {
  SSO_SERVER_PROVIDER_ID,
  UD_PROVIDER_ID,
} from '@/lib/account-api-contracts';
import type {
  SsoServerProviderId,
  UdProviderId,
} from '@/lib/account-api-contracts';

export const WEB_SIGN_IN_MODES = ['legacy-ud', 'oidc'] as const;

export type WebSignInMode = (typeof WEB_SIGN_IN_MODES)[number];

export function isWebSignInMode(value: unknown): value is WebSignInMode {
  return (
    typeof value === 'string' &&
    WEB_SIGN_IN_MODES.some((mode) => mode === value)
  );
}

export const LEGACY_PROVIDER_FAILED_ERROR =
  'Unable to log in with that provider.';

export const OIDC_SIGN_IN_FAILED_ERROR = 'Login failed. Please try again.';

const MODE_ERROR_MESSAGES: Record<WebSignInMode, string> = {
  'legacy-ud': LEGACY_PROVIDER_FAILED_ERROR,
  oidc: OIDC_SIGN_IN_FAILED_ERROR,
};

const MODE_PROVIDER_IDS: Record<WebSignInMode, WebSignInProviderId> = {
  'legacy-ud': UD_PROVIDER_ID,
  oidc: SSO_SERVER_PROVIDER_ID,
};

export type WebSignInProviderId = UdProviderId | SsoServerProviderId;

export interface SafeWebSignInUiConfig {
  mode: WebSignInMode;

  providerId: WebSignInProviderId | null;

  signInEnabled: boolean;

  errorMessage: string;
}

const SAFE_WEB_SIGN_IN_UI_CONFIG_KEY_SET = {
  mode: true,
  providerId: true,
  signInEnabled: true,
  errorMessage: true,
} satisfies Record<keyof SafeWebSignInUiConfig, true>;

export const SAFE_WEB_SIGN_IN_UI_CONFIG_KEYS: ReadonlyArray<
  keyof SafeWebSignInUiConfig
> = ['mode', 'providerId', 'signInEnabled', 'errorMessage'];

export const INERT_WEB_SIGN_IN_UI_CONFIG: SafeWebSignInUiConfig = {
  mode: 'legacy-ud',
  providerId: null,
  signInEnabled: false,
  errorMessage: LEGACY_PROVIDER_FAILED_ERROR,
};

export function buildWebSignInUiConfig(
  mode: WebSignInMode,
  enabled: boolean,
): SafeWebSignInUiConfig {
  return {
    mode,
    providerId: enabled ? MODE_PROVIDER_IDS[mode] : null,
    signInEnabled: enabled,
    errorMessage: MODE_ERROR_MESSAGES[mode],
  };
}

export function inertWebSignInUiConfig(
  mode: WebSignInMode,
): SafeWebSignInUiConfig {
  return buildWebSignInUiConfig(mode, false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isSafeWebSignInUiConfig(
  value: unknown,
): value is SafeWebSignInUiConfig {
  if (!isRecord(value)) return false;

  const keys = Object.keys(value);
  if (keys.length !== SAFE_WEB_SIGN_IN_UI_CONFIG_KEYS.length) return false;
  if (
    !keys.every((key) => Object.hasOwn(SAFE_WEB_SIGN_IN_UI_CONFIG_KEY_SET, key))
  ) {
    return false;
  }

  const { mode, providerId, signInEnabled, errorMessage } = value;

  if (!isWebSignInMode(mode)) return false;
  if (typeof signInEnabled !== 'boolean') return false;
  if (typeof errorMessage !== 'string') return false;

  if (providerId !== null && providerId !== MODE_PROVIDER_IDS[mode]) {
    return false;
  }
  if (errorMessage !== MODE_ERROR_MESSAGES[mode]) return false;

  return signInEnabled === (providerId !== null);
}
