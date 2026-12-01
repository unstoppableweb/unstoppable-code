import { createHmac, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';

/**
 * HMAC-signed, expiring bearer tokens for links in email (unsubscribe links
 * and the like), extracted from the digest unsubscribe token so every email
 * capability shares one construction.
 *
 * Wire format: `<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`. The HMAC
 * covers `<context>.<body>`, so a token minted for one purpose is never valid
 * for another even when both payload schemas would accept it. Bumping a
 * context's version invalidates its outstanding tokens by design.
 */
export interface SignedTokenOptions<TPayload extends { exp: number }> {
  /** Domain separation prefix, for example `digest-unsubscribe:v1`. */
  readonly context: string;
  /** Strict payload schema. It must require `exp` (epoch seconds). */
  readonly schema: z.ZodType<TPayload>;
  /** How long a minted token stays redeemable. */
  readonly ttlSeconds: number;
  /** Names the feature in the missing-key error, for example `digest unsubscribe links`. */
  readonly purpose: string;
}

type SigningEnv = Record<string, string | undefined>;

/**
 * Signing keys, newest first, matching `getSigningSecrets()`
 * (`two-factor-session.ts`): the `BETTER_AUTH_SECRETS` rotation list followed
 * by the legacy single `BETTER_AUTH_SECRET`.
 *
 * Reading only `BETTER_AUTH_SECRET` would kill every outstanding token at a
 * key rotation, and these tokens live for weeks. Signing uses the first key;
 * verification accepts any, so tokens minted before a rotation keep working
 * through it.
 *
 * Duplicated rather than imported so the `env` injection point keeps working
 * in tests; `getSigningSecrets()` reads `process.env` directly.
 */
function signingSecrets(env: SigningEnv, purpose: string): string[] {
  const rotated = (env.BETTER_AUTH_SECRETS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .map((entry) => {
      const separator = entry.indexOf(':');
      return separator === -1 ? '' : entry.slice(separator + 1).trim();
    })
    .filter(Boolean);
  const legacy = env.BETTER_AUTH_SECRET?.trim();
  if (legacy) rotated.push(legacy);
  if (rotated.length === 0)
    throw new Error(`BETTER_AUTH_SECRET is required for ${purpose}`);
  return rotated;
}

function signBody(context: string, body: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`${context}.${body}`).digest();
}

/**
 * Mint a token for `claims`, adding `exp = now + ttlSeconds`. Throws when the
 * claims do not satisfy the schema, so a malformed token is never emailed.
 */
export function createSignedToken<TPayload extends { exp: number }>(
  options: SignedTokenOptions<TPayload>,
  claims: Omit<TPayload, 'exp'>,
  env: SigningEnv = process.env,
  now: Date = new Date(),
): string {
  const payload = options.schema.parse({
    ...claims,
    exp: Math.floor(now.getTime() / 1000) + options.ttlSeconds,
  });
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = signBody(
    options.context,
    body,
    signingSecrets(env, options.purpose)[0],
  ).toString('base64url');
  return `${body}.${signature}`;
}

/**
 * The verified payload, or `null` for a forged, malformed or expired token.
 * The caller cannot tell those apart, which is intended.
 */
export function verifySignedToken<TPayload extends { exp: number }>(
  options: SignedTokenOptions<TPayload>,
  token: string,
  env: SigningEnv = process.env,
  now: Date = new Date(),
): TPayload | null {
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  // Every key is tried so a token minted before a rotation survives it. The
  // comparison stays constant-time per candidate.
  const matched = signingSecrets(env, options.purpose).some((candidate) => {
    const expected = signBody(options.context, body, candidate);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
  if (!matched) return null;
  let payload: TPayload;
  try {
    payload = options.schema.parse(
      JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    );
  } catch {
    return null;
  }
  // Checked AFTER the signature so an expired token is indistinguishable from
  // a forged one, and so `exp` itself cannot be tampered with.
  if (payload.exp * 1000 <= now.getTime()) return null;
  return payload;
}
