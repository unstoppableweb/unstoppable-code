// ---------------------------------------------------------------------------
// Signed `state` for "Add to Slack" (CAN-7689).
//
// The start route mints a 32-byte nonce, sets it in a host-only cookie on the
// callback host, and signs `{ v, kind, nonceHash, frontendOrigin, redirectUri,
// createdAt }` into `state` with the Better Auth keyring (the GitHub Setup
// envelope, `lib/github/setup-state.ts`). The callback accepts the code only
// when the signature verifies, the payload is this flow's exact shape, the
// signed callback URL is its own, the attempt is fresh, and the browser holds
// the nonce. Nothing is stored: no table, no migration, no new secret.
//
// Pure: no database access and no logging.
// ---------------------------------------------------------------------------

import {
  GITHUB_SETUP_STATE_TTL_MS,
  GITHUB_SETUP_STATE_TTL_SECONDS,
  constantTimeEqual,
  readSignedGitHubSetupState,
  signGitHubSetupState,
} from '@/lib/github/setup-state';
import {
  hashLinkSecret,
  isLinkSecretShape,
  mintLinkSecret,
} from '@/lib/slack/link/tokens';

export const SLACK_INSTALL_STATE_KIND = 'slack-install';
export const SLACK_INSTALL_STATE_VERSION = 1;
/** The nonce cookie. One name, so a newer attempt in a browser replaces an older one. */
export const SLACK_INSTALL_STATE_COOKIE = 'canopy_slack_install_state';
/** Lifetime of an install attempt and of its nonce cookie (10 minutes). */
export const SLACK_INSTALL_STATE_TTL_MS = GITHUB_SETUP_STATE_TTL_MS;
export const SLACK_INSTALL_STATE_TTL_SECONDS = GITHUB_SETUP_STATE_TTL_SECONDS;
/** How far ahead of the clock a `createdAt` may be and still count as fresh. */
export const SLACK_INSTALL_STATE_FUTURE_SKEW_MS = 30_000;

export interface SlackInstallStatePayload {
  readonly v: typeof SLACK_INSTALL_STATE_VERSION;
  readonly kind: typeof SLACK_INSTALL_STATE_KIND;
  /** SHA-256 hex of the nonce held in the browser's cookie. */
  readonly nonceHash: string;
  /** The page origin to return the visitor to. */
  readonly frontendOrigin: string;
  /** The exact `redirect_uri` the authorize URL carried. */
  readonly redirectUri: string;
  /** Canonical ISO timestamp of the start. */
  readonly createdAt: string;
}

export type SlackInstallStateFreshness = 'fresh' | 'expired' | 'future';

export type InspectedSlackInstallState =
  | { readonly kind: 'unverified' }
  | {
      readonly kind: 'verified';
      readonly payload: SlackInstallStatePayload;
      readonly freshness: SlackInstallStateFreshness;
    };

const PAYLOAD_KEYS = [
  'createdAt',
  'frontendOrigin',
  'kind',
  'nonceHash',
  'redirectUri',
  'v',
] as const;
const NONCE_HASH_PATTERN = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function isCanonicalOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.origin !== value) return false;
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname))
  );
}

function isParsableUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function isSlackInstallStatePayload(
  value: unknown,
): value is SlackInstallStatePayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  if (
    keys.length !== PAYLOAD_KEYS.length ||
    keys.some((key, index) => key !== PAYLOAD_KEYS[index])
  ) {
    return false;
  }
  const nonceHash: unknown = Reflect.get(value, 'nonceHash');
  return (
    Reflect.get(value, 'v') === SLACK_INSTALL_STATE_VERSION &&
    Reflect.get(value, 'kind') === SLACK_INSTALL_STATE_KIND &&
    typeof nonceHash === 'string' &&
    NONCE_HASH_PATTERN.test(nonceHash) &&
    isCanonicalOrigin(Reflect.get(value, 'frontendOrigin')) &&
    isParsableUrl(Reflect.get(value, 'redirectUri')) &&
    isCanonicalTimestamp(Reflect.get(value, 'createdAt'))
  );
}

function freshnessOf(createdAt: string, now: Date): SlackInstallStateFreshness {
  const age = now.getTime() - Date.parse(createdAt);
  if (age < -SLACK_INSTALL_STATE_FUTURE_SKEW_MS) return 'future';
  if (age > SLACK_INSTALL_STATE_TTL_MS) return 'expired';
  return 'fresh';
}

/**
 * Mints a nonce and signs a state for one install attempt. Returns `null`
 * when no signing secret is configured. Only the nonce's hash enters `state`;
 * the raw nonce goes to the browser's cookie.
 */
export function createSlackInstallState(
  input: { readonly frontendOrigin: string; readonly redirectUri: string },
  now: Date,
): { readonly state: string; readonly nonce: string } | null {
  const nonce = mintLinkSecret();
  const payload: SlackInstallStatePayload = {
    v: SLACK_INSTALL_STATE_VERSION,
    kind: SLACK_INSTALL_STATE_KIND,
    nonceHash: hashLinkSecret(nonce),
    frontendOrigin: input.frontendOrigin,
    redirectUri: input.redirectUri,
    createdAt: now.toISOString(),
  };
  const state = signGitHubSetupState(payload);
  return state === null ? null : { state, nonce };
}

/**
 * Verifies `state` and classifies its freshness. `unverified` covers a bad
 * signature and any payload that is not exactly this flow's kind, version
 * and shape; nothing in it may be trusted.
 */
export function inspectSlackInstallState(
  state: string,
  now: Date,
): InspectedSlackInstallState {
  const signed = readSignedGitHubSetupState(state);
  if (!signed || !isSlackInstallStatePayload(signed.payload)) {
    return { kind: 'unverified' };
  }
  return {
    kind: 'verified',
    payload: signed.payload,
    freshness: freshnessOf(signed.payload.createdAt, now),
  };
}

/** Whether the browser's cookie holds the nonce this state was signed for. */
export function matchesSlackInstallNonce(
  payload: SlackInstallStatePayload,
  cookieValue: string | null,
): boolean {
  return (
    isLinkSecretShape(cookieValue) &&
    constantTimeEqual(hashLinkSecret(cookieValue), payload.nonceHash)
  );
}
