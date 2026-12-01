/** Pure, isomorphic server-to-client web sign-in contract. */

import {
  SSO_SERVER_PROVIDER_ID,
  UD_PROVIDER_ID,
} from '@/lib/account-api-contracts';
import type {
  SsoServerProviderId,
  UdProviderId,
} from '@/lib/account-api-contracts';

/**
 * The two mutually exclusive web sign-in modes. Exactly one generic-OAuth
 * provider is ever registered, so a single {@link SafeWebSignInUiConfig} can
 * never advertise both. Registration does not determine chooser visibility:
 * legacy UD remains available to the backend; only OIDC adds a chooser button.
 *
 * `legacy-ud` is the default and the deployed behavior. The backend maps its
 * environment variable onto this union; that variable's name is a
 * backend-internal detail and must not appear in frontend code.
 */
export const WEB_SIGN_IN_MODES = ['legacy-ud', 'oidc'] as const;

/** A resolved web sign-in mode. */
export type WebSignInMode = (typeof WEB_SIGN_IN_MODES)[number];

/** Narrow an arbitrary value to a {@link WebSignInMode}. */
export function isWebSignInMode(value: unknown): value is WebSignInMode {
  return (
    typeof value === 'string' &&
    WEB_SIGN_IN_MODES.some((mode) => mode === value)
  );
}

/**
 * Legacy `/login?error=...` banner copy. Byte-for-byte the string
 * `login-content.tsx` has always rendered. Changing this value is a legacy
 * behavior change and breaks the "equivalent when OIDC mode is disabled"
 * clause.
 */
export const LEGACY_PROVIDER_FAILED_ERROR =
  'Unable to sign in with that provider.';

/** OIDC-mode `/login?error=...` banner copy. */
export const OIDC_SIGN_IN_FAILED_ERROR = 'Sign-in failed. Please try again.';

/**
 * The error copy each mode renders. Declared as a total map so a future mode
 * cannot be added without choosing its banner string.
 */
const MODE_ERROR_MESSAGES: Record<WebSignInMode, string> = {
  'legacy-ud': LEGACY_PROVIDER_FAILED_ERROR,
  oidc: OIDC_SIGN_IN_FAILED_ERROR,
};

/**
 * The generic-OAuth provider each mode may register, or `null` when the mode
 * resolves inert. Declared as a total map for the same reason as
 * {@link MODE_ERROR_MESSAGES}.
 */
const MODE_PROVIDER_IDS: Record<WebSignInMode, WebSignInProviderId> = {
  'legacy-ud': UD_PROVIDER_ID,
  oidc: SSO_SERVER_PROVIDER_ID,
};

/**
 * The registered generic-OAuth provider ids. Since Better Auth 1.7 both are
 * social providers (`authClient.signIn.social({ provider })` for browser
 * callers) whose redirect URI stays `/oauth2/callback/<id>`.
 * Legacy UD registration is retained independently of chooser visibility.
 */
export type WebSignInProviderId = UdProviderId | SsoServerProviderId;

/**
 * The ONLY web sign-in value permitted to cross from the server to the browser.
 *
 * SECURITY — this type must never gain a field carrying:
 *   - the OAuth client secret
 *   - issuer credentials, or an issuer URL containing userinfo
 *   - the raw discovery document or any endpoint resolved from it
 *   - tokens, authorization codes, `state`, `nonce`, or a PKCE verifier
 *
 * Every field below is a plain JSON primitive so the RSC boundary can serialize
 * it; do not add functions, class instances, Date objects, or Symbols.
 */
export interface SafeWebSignInUiConfig {
  /** Which sign-in mode the server resolved, including mode-specific errors. */
  mode: WebSignInMode;

  /**
   * Provider id to hand to `authClient.signIn.social({ provider })`.
   * `null` means no generic-OAuth provider is registered. A registered provider
   * need not have a chooser button; legacy UD remains backend-only.
   */
  providerId: WebSignInProviderId | null;

  /**
   * Whether the generic-OAuth provider is available. Always equals
   * `providerId !== null`; carried explicitly so availability cannot drift.
   * Chooser visibility additionally depends on the provider: only OIDC renders.
   */
  signInEnabled: boolean;

  /** Copy rendered in the `/login?error=...` banner for this mode. */
  errorMessage: string;
}

/**
 * Every key of {@link SafeWebSignInUiConfig}, as a total map.
 *
 * SECRET-LEAK TRIPWIRE — compile-time half.
 * `Record<keyof SafeWebSignInUiConfig, true>` makes a field added to the
 * interface a type error until it is listed here as well, and rejects a key
 * that is not on the interface. Widening the server -> browser payload
 * therefore cannot happen quietly in a single place.
 */
const SAFE_WEB_SIGN_IN_UI_CONFIG_KEY_SET = {
  mode: true,
  providerId: true,
  signInEnabled: true,
  errorMessage: true,
} satisfies Record<keyof SafeWebSignInUiConfig, true>;

/**
 * The exact key set of {@link SafeWebSignInUiConfig}, in declaration order.
 *
 * SECRET-LEAK TRIPWIRE — runtime half. {@link isSafeWebSignInUiConfig} and the
 * contract tests assert key-set *equality* against this list, not a subset
 * match, so an extra field carrying a client secret, discovery document, or
 * token is rejected instead of quietly shipping to the browser.
 */
export const SAFE_WEB_SIGN_IN_UI_CONFIG_KEYS: ReadonlyArray<
  keyof SafeWebSignInUiConfig
> = ['mode', 'providerId', 'signInEnabled', 'errorMessage'];

/**
 * The payload for "no generic-OAuth provider is registered." Used when UD values
 * are absent in legacy mode, and when OIDC config resolution fails closed.
 *
 * The login page still renders — Google, GitHub, and email/password are
 * unaffected. OIDC has no chooser button when inert; legacy UD has none
 * regardless of registration.
 */
export const INERT_WEB_SIGN_IN_UI_CONFIG: SafeWebSignInUiConfig = {
  mode: 'legacy-ud',
  providerId: null,
  signInEnabled: false,
  errorMessage: LEGACY_PROVIDER_FAILED_ERROR,
};

/**
 * Build a {@link SafeWebSignInUiConfig} for `mode`, describing backend provider
 * availability independently of chooser visibility.
 *
 * Total and pure so provider, enablement, and mode-specific error copy cannot
 * drift.
 */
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

/**
 * The inert (provider-unavailable) payload for `mode`. `legacy-ud` returns a value
 * deep-equal to {@link INERT_WEB_SIGN_IN_UI_CONFIG}.
 */
export function inertWebSignInUiConfig(
  mode: WebSignInMode,
): SafeWebSignInUiConfig {
  return buildWebSignInUiConfig(mode, false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Runtime shape check used by the contract tests on both sides.
 *
 * Enforces the exact key set, enablement relationship, and mode-specific
 * provider/error pairings before the value crosses the RSC boundary.
 */
export function isSafeWebSignInUiConfig(
  value: unknown,
): value is SafeWebSignInUiConfig {
  if (!isRecord(value)) return false;

  // Reject both missing keys and accidental secret-bearing extras.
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

  // A mode may advertise only its own provider and error copy.
  if (providerId !== null && providerId !== MODE_PROVIDER_IDS[mode]) {
    return false;
  }
  if (errorMessage !== MODE_ERROR_MESSAGES[mode]) return false;

  // The redundant flag must agree with the provider it summarizes.
  return signInEnabled === (providerId !== null);
}
