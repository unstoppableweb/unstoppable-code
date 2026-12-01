// ---------------------------------------------------------------------------
// Signed state for the GitHub App's single fixed Setup URL (REG-3020).
//
// Shared by the organization connect flow (state version 1,
// `lib/teams/github-connection-service.ts`) and the personal cloud install flow
// (state version 2, `./cloud-install-state.ts`). Both sign with the existing
// Better Auth keyring, so a state minted by any host that shares the keyring
// verifies on the Setup-URL host:
//   - sign with the current key: the first `BETTER_AUTH_SECRETS` entry
//     (`<version>:<secret>,...`), else `BETTER_AUTH_SECRET`;
//   - verify against every configured key, so a rotated-out key keeps working
//     while it is still listed (see `two-factor-session.getSigningSecrets`).
// No new secret or environment variable.
//
// The wire format is `<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`. This
// module checks only the envelope; payload shape, flow kind and any stricter
// timestamp rules belong to each flow's own guard, so the organization flow's
// verification semantics stay exactly as they were before the extraction.
// ---------------------------------------------------------------------------

import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSigningSecrets } from '@/lib/two-factor-session';

/** Lifetime of a Setup-URL install state and of its nonce cookie. */
export const GITHUB_SETUP_STATE_TTL_MS = 10 * 60 * 1000;

/** The same lifetime as a cookie `Max-Age`. */
export const GITHUB_SETUP_STATE_TTL_SECONDS = Math.floor(
  GITHUB_SETUP_STATE_TTL_MS / 1000,
);

function encodePayload(payload: object): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function sign(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(encodedPayload, 'utf8')
    .digest('base64url');
}

/** Length-safe constant-time string comparison. */
export function constantTimeEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

/**
 * Sign `payload` with the current signing key. Returns `null` when no signing
 * secret is configured; each flow maps that to its own error.
 */
export function signGitHubSetupState(payload: object): string | null {
  const secret = getSigningSecrets()[0];
  if (!secret) {
    return null;
  }
  const encoded = encodePayload(payload);
  return `${encoded}.${sign(encoded, secret)}`;
}

/**
 * Verify the envelope's HMAC against every accepted key, then decode its JSON.
 * Returns `null` for a malformed envelope, an unknown key, a tampered payload or
 * signature, or a payload that is not JSON. The payload is untrusted in shape:
 * callers must validate it before use.
 */
export function readSignedGitHubSetupState(
  state: string,
): { payload: unknown } | null {
  const [encoded, signature, extra] = state.split('.');
  if (!encoded || !signature || extra !== undefined) {
    return null;
  }
  const signatureValid = getSigningSecrets().some((secret) =>
    constantTimeEqual(signature, sign(encoded, secret)),
  );
  if (!signatureValid) {
    return null;
  }
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );
    return { payload };
  } catch {
    return null;
  }
}

/**
 * Whether a state created at `createdAt` is still within its lifetime at
 * `nowMs`. The boundary is inclusive, and a timestamp ahead of the clock passes:
 * these are the organization flow's original semantics. The personal flow adds
 * its own future clock-skew bound on top.
 */
export function isGitHubSetupStateWithinTtl(
  createdAt: string,
  nowMs: number = Date.now(),
): boolean {
  const createdAtMs = Date.parse(createdAt);
  return (
    Number.isFinite(createdAtMs) &&
    nowMs - createdAtMs <= GITHUB_SETUP_STATE_TTL_MS
  );
}

/**
 * Serialize a Setup-URL nonce cookie: host-only (no `Domain`), `Path=/`,
 * `HttpOnly`, `SameSite=Lax`, then `Max-Age` and, when requested, `Secure`.
 * The same attribute list issues and expires a cookie, so a deletion matches
 * the cookie it replaces.
 */
export function serializeGitHubSetupNonceCookie(input: {
  name: string;
  value: string;
  maxAgeSeconds: number;
  secure: boolean;
}): string {
  const attributes = [
    `${input.name}=${input.value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${input.maxAgeSeconds}`,
  ];
  if (input.secure) {
    attributes.push('Secure');
  }
  return attributes.join('; ');
}
